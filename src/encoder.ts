import { MAX as VLI_MAX, MIN as VLI_MIN, length as vliLength, writeTo } from "quicvarint";
import * as errors from "./errors";
import { requestOrigin } from "./request-origin";
import { BHttpRequestStreamEncoder, BHttpResponseStreamEncoder, trimOws } from "./stream-encoder";

// Request control data uses UTF-8. Header fields use opaque ByteString octets.
const te = new TextEncoder();

function requestUrl(request: Request): URL {
	const url = new URL(request.url);
	if (url.host === "" || !url.pathname.startsWith("/")) {
		throw new errors.NotSupportedError(
			"BHTTP Fetch requests require a host and a slash-prefixed path",
		);
	}
	requestOrigin(url.protocol.slice(0, -1), url.host, request.headers);
	return url;
}

function encodeByteString(value: string): Uint8Array {
	const bytes = new Uint8Array(value.length);
	for (let i = 0; i < value.length; i++) {
		const code = value.charCodeAt(i);
		if (code > 0xff) throw new TypeError("Header characters must fit in a single byte");
		bytes[i] = code;
	}
	return bytes;
}

class EncoderContext {
	public buf: Uint8Array;
	public p = 0;
	public framingIndicator = 0;
	public headerSize: number;
	public body: Uint8Array[];
	public bodySize = 0;
	// Header name/value pairs, pre-encoded as opaque octets.
	public headerPairs: Array<[Uint8Array, Uint8Array]> = [];

	constructor() {
		this.buf = new Uint8Array(0);
		this.headerSize = 0;
		this.body = [];
	}

	protected calculateVliSize(v: number): number {
		try {
			return vliLength(v);
		} catch (e) {
			throw new errors.NotSupportedError(`Over ${VLI_MAX}-length value is not supported.`, {
				cause: e,
			});
		}
	}

	// Bytes needed to encode a VLI-prefixed byte string.
	protected fieldSize(bytes: Uint8Array): number {
		return this.calculateVliSize(bytes.length) + bytes.length;
	}

	// Header field values are opaque octets represented by Fetch ByteStrings.
	protected encodeHeaders(headers: Headers) {
		this.headerPairs = [];
		this.headerSize = 0;
		headers.forEach((value, key) => {
			const k = encodeByteString(key);
			const v = encodeByteString(trimOws(value));
			this.headerPairs.push([k, v]);
			this.headerSize += this.fieldSize(k) + this.fieldSize(v);
		});
	}

	protected async readBody(
		body: ReadableStream<Uint8Array> | null | undefined,
		arrayBuffer: () => Promise<ArrayBuffer>,
		encodedSize: (bodySize: number) => number,
		maxMessageSize: number,
		metadataSize: number,
		maxMetadataSize: number,
	) {
		const checkSize = () => {
			const size = encodedSize(this.bodySize);
			if (size > maxMessageSize) throw messageLimitExceeded(size, maxMessageSize);
			return size;
		};
		let messageSize: number;
		try {
			checkMetadataSize(metadataSize, maxMetadataSize);
			messageSize = checkSize();
		} catch (error) {
			try {
				await body?.cancel(error);
			} catch {}
			throw error;
		}
		if (body == null) {
			const value = new Uint8Array(await arrayBuffer());
			this.body = value.byteLength === 0 ? [] : [value];
			this.bodySize = value.byteLength;
			return this.bodySize === 0 ? messageSize : checkSize();
		}

		const reader = body.getReader();
		try {
			for (;;) {
				const { done, value } = await reader.read();
				if (done) return messageSize;
				if (value.byteLength > 0) {
					this.bodySize += value.byteLength;
					messageSize = checkSize();
					this.body.push(value);
				}
			}
		} catch (error) {
			try {
				await reader.cancel(error);
			} catch {}
			throw error;
		} finally {
			reader.releaseLock();
		}
	}
}

class RequestEncoderContext extends EncoderContext {
	public request: Request;
	public url: URL;
	public method: Uint8Array = new Uint8Array(0);
	public scheme: Uint8Array = new Uint8Array(0);
	public authority: Uint8Array = new Uint8Array(0);
	public path: Uint8Array = new Uint8Array(0);

	constructor(request: Request) {
		super();
		this.request = request;
		this.url = requestUrl(request);
	}

	public async setup(maxMessageSize: number, padding: Padding, maxMetadataSize: number) {
		// Request control data is UTF-8; header fields are opaque octets.
		this.method = te.encode(this.request.method);
		this.scheme = te.encode(this.url.protocol.slice(0, this.url.protocol.length - 1));
		this.authority = te.encode(this.url.host);
		this.path = te.encode(this.url.pathname + this.url.search);
		this.encodeHeaders(this.request.headers);
		const size = await this.readBody(
			this.request.body,
			() => this.request.arrayBuffer(),
			(bodySize) => paddedSize(this.calculateEncodedRequestSize(bodySize), padding),
			maxMessageSize,
			// The decoder does not charge the content length prefix (1 byte when empty).
			this.calculateEncodedRequestSize(0) - 1,
			maxMetadataSize,
		);
		// Setup the output buffer.
		this.buf = new Uint8Array(size);
	}

	private calculateEncodedRequestSize(bodySize: number): number {
		let len = 1; // framing indicator

		// Request Control Data
		len += this.fieldSize(this.method);
		len += this.fieldSize(this.scheme);
		len += this.fieldSize(this.authority);
		len += this.fieldSize(this.path);

		// Known Length Headers
		len += this.calculateVliSize(this.headerSize);
		len += this.headerSize;

		// Known Length Content
		len += this.calculateVliSize(bodySize);
		len += bodySize;

		// Known Length Trailers
		len += 1; // The trailer size = 0;

		// No padding
		return len;
	}
}

class ResponseEncoderContext extends EncoderContext {
	public response: Response;

	constructor(response: Response) {
		super();
		this.response = response;
	}

	public async setup(maxMessageSize: number, padding: Padding, maxMetadataSize: number) {
		// Pre-encode header fields as opaque octets.
		this.encodeHeaders(this.response.headers);
		const size = await this.readBody(
			this.response.body,
			() => this.response.arrayBuffer(),
			(bodySize) => paddedSize(this.calculateEncodedResponseSize(bodySize), padding),
			maxMessageSize,
			// The decoder does not charge the content length prefix (1 byte when empty).
			this.calculateEncodedResponseSize(0) - 1,
			maxMetadataSize,
		);
		// Setup the output buffer.
		this.buf = new Uint8Array(size);
	}

	private calculateEncodedResponseSize(bodySize: number): number {
		let len = 1; // framing indicator

		// Response Control Data
		len += 2;

		// Known Length Headers
		len += this.calculateVliSize(this.headerSize);
		len += this.headerSize;

		// Known Length Content
		len += this.calculateVliSize(bodySize);
		len += bodySize;

		// Known Length Trailers
		len += 1; // The trailer size = 0;

		// No padding
		return len;
	}
}

export class BHttpEncoder {
	public async encodeRequest(src: Request, options: BHttpEncoderOptions = {}): Promise<Uint8Array> {
		// Setup RequestEncoderContext.
		const ctx = new RequestEncoderContext(src);
		await ctx.setup(
			resolveMaxMessageSize(options.maxMessageSize),
			resolvePadding(options.padding),
			errors.metadataSizeLimit(options),
		);

		// Do BHTTP encoding.
		return this.encodeKnownLengthRequest(ctx);
	}

	public async encodeResponse(
		src: Response,
		options: BHttpEncoderOptions = {},
	): Promise<Uint8Array> {
		if (!Number.isInteger(src.status) || src.status < 200 || src.status >= 600) {
			throw new Error("Final status must be 200-599");
		}
		// Setup ResponseEncoderContext.
		const ctx = new ResponseEncoderContext(src);
		await ctx.setup(
			resolveMaxMessageSize(options.maxMessageSize),
			resolvePadding(options.padding),
			errors.metadataSizeLimit(options),
		);

		// Do BHTTP encoding.
		return this.encodeKnownLengthResponse(ctx);
	}

	/** Encode a Request as an indeterminate-length, backpressure-aware BHTTP stream. */
	public encodeRequestStream(
		src: Request,
		options: BHttpEncoderOptions = {},
	): ReadableStream<Uint8Array> {
		const url = requestUrl(src);
		const encoder = new BHttpRequestStreamEncoder();
		return this.encodeStream(
			encoder.encodePreamble(
				src.method,
				url.protocol.slice(0, -1),
				url.host,
				url.pathname + url.search,
				src.headers,
			),
			src.body,
			encoder,
			options,
		);
	}

	/** Encode a Response as an indeterminate-length, backpressure-aware BHTTP stream. */
	public encodeResponseStream(
		src: Response,
		options: BHttpEncoderOptions = {},
	): ReadableStream<Uint8Array> {
		const encoder = new BHttpResponseStreamEncoder();
		return this.encodeStream(
			encoder.encodePreamble(src.status, src.headers),
			src.body,
			encoder,
			options,
		);
	}

	private encodeStream(
		preamble: Uint8Array,
		body: ReadableStream<Uint8Array> | null,
		encoder: {
			encodeContentChunkParts(chunk: Uint8Array): [Uint8Array, Uint8Array];
			encodeEnd(): Uint8Array;
		},
		options: BHttpEncoderOptions,
	): ReadableStream<Uint8Array> {
		const padding = resolvePadding(options.padding);
		const maxMessageSize = resolveMaxMessageSize(options.maxMessageSize);
		const maxMetadataSize = errors.metadataSizeLimit(options);
		let size = preamble.length;
		let remaining = 0;
		let ended = false;
		const checkSize = () => {
			const padded = paddedSize(size, padding);
			if (padded > maxMessageSize) throw messageLimitExceeded(padded, maxMessageSize);
			return padded;
		};
		const reader = body?.getReader();
		let released = false;
		const release = () => {
			if (released || reader === undefined) return;
			released = true;
			reader.releaseLock();
		};

		const fail = async (error: unknown): Promise<never> => {
			try {
				if (!released) await reader?.cancel(error);
			} catch {}
			release();
			throw error;
		};

		return new ReadableStream<Uint8Array>({
			start(controller) {
				try {
					checkMetadataSize(preamble.length, maxMetadataSize);
					checkSize();
					controller.enqueue(preamble);
				} catch (error) {
					return fail(error);
				}
			},
			async pull(controller) {
				try {
					if (ended) {
						// Bound padding allocation and emit only on readable demand.
						const length = Math.min(remaining, 16_384);
						controller.enqueue(new Uint8Array(length));
						remaining -= length;
						if (remaining === 0) controller.close();
						return;
					}
					if (reader !== undefined) {
						const { done, value } = await reader.read();
						if (!done) {
							if (value.length > 0) {
								const [prefix, data] = encoder.encodeContentChunkParts(value);
								size += prefix.length + data.length;
								checkSize();
								controller.enqueue(prefix);
								controller.enqueue(data);
							}
							return;
						}
					}
					const end = encoder.encodeEnd();
					// The decoder does not charge the 1-byte content terminator.
					checkMetadataSize(preamble.length + end.length - 1, maxMetadataSize);
					size += end.length;
					const padded = checkSize();
					release();
					controller.enqueue(end);
					remaining = padded - size;
					ended = true;
					if (remaining === 0) controller.close();
				} catch (error) {
					return fail(error);
				}
			},
			async cancel(reason) {
				try {
					if (!released) await reader?.cancel(reason);
				} finally {
					release();
				}
			},
		});
	}

	private encodeKnownLengthRequest(ctx: RequestEncoderContext): Uint8Array {
		this.encodeVli(ctx, 0);

		// Request Control Data
		this.encodeVliAndValue(ctx, ctx.method);
		this.encodeVliAndValue(ctx, ctx.scheme);
		this.encodeVliAndValue(ctx, ctx.authority);
		this.encodeVliAndValue(ctx, ctx.path);

		// Known Length Headers
		this.encodeVli(ctx, ctx.headerSize);
		for (const [key, value] of ctx.headerPairs) {
			this.encodeVliAndValue(ctx, key);
			this.encodeVliAndValue(ctx, value);
		}

		// Known Length Content
		this.encodeVli(ctx, ctx.bodySize);
		for (const chunk of ctx.body) {
			ctx.buf.set(chunk, ctx.p);
			ctx.p += chunk.byteLength;
		}

		// Known Length Trailers
		this.encodeVli(ctx, 0);

		// The remaining bytes are zero padding.
		return ctx.buf;
	}

	private encodeKnownLengthResponse(ctx: ResponseEncoderContext): Uint8Array {
		this.encodeVli(ctx, 1);

		// Response Control Data
		this.encodeVli(ctx, ctx.response.status);

		// Known Length Headers
		this.encodeVli(ctx, ctx.headerSize);
		for (const [key, value] of ctx.headerPairs) {
			this.encodeVliAndValue(ctx, key);
			this.encodeVliAndValue(ctx, value);
		}

		// Known Length Content
		this.encodeVli(ctx, ctx.bodySize);
		for (const chunk of ctx.body) {
			ctx.buf.set(chunk, ctx.p);
			ctx.p += chunk.byteLength;
		}

		// Known Length Trailers
		this.encodeVli(ctx, 0);

		// The remaining bytes are zero padding.
		return ctx.buf;
	}

	private encodeVliAndValue(ctx: EncoderContext, bytes: Uint8Array) {
		this.encodeVli(ctx, bytes.length);
		ctx.buf.set(bytes, ctx.p);
		ctx.p += bytes.length;
		return;
	}

	private encodeVli(ctx: EncoderContext, v: number) {
		// Range-check here rather than catching, so a writeTo overflow -- which
		// means this encoder mis-sized its own buffer -- is not relabelled as
		// unsupported input.
		if (v < VLI_MIN || v > VLI_MAX) {
			throw new errors.NotSupportedError(`Over ${VLI_MAX}-length value is not supported.`);
		}
		writeTo(ctx, v);
	}
}

export type Padding = number | ((size: number) => number);

export interface BHttpEncoderOptions {
	/** Maximum encoded bytes, including padding. */
	readonly maxMessageSize?: number;
	/**
	 * A byte multiple (0 disables padding), or a function from unpadded size to padded total.
	 * Functions must return a safe integer >= size and must never decrease as size grows:
	 * streaming encoders check the padded size against maxMessageSize as bytes arrive.
	 * @default 0
	 */
	readonly padding?: Padding;
	/**
	 * Maximum encoded non-content bytes, matching the decoder option of the same name.
	 * @default 65536
	 */
	readonly maxMetadataSize?: number;
}

function resolveMaxMessageSize(value = Number.MAX_SAFE_INTEGER): number {
	if (!Number.isSafeInteger(value) || value < 0) {
		throw new RangeError(`maxMessageSize must be a non-negative integer, got ${value}`);
	}
	return value;
}

function messageLimitExceeded(size: number, limit: number): errors.MessageLimitExceededError {
	return new errors.MessageLimitExceededError(
		`BHTTP message size ${size} exceeds maxMessageSize ${limit}`,
	);
}

function checkMetadataSize(size: number, limit: number) {
	if (size > limit) {
		throw new errors.MetadataLimitExceededError(
			`BHTTP metadata size ${size} exceeds maxMetadataSize ${limit}`,
		);
	}
}

function resolvePadding(value: Padding = 0) {
	if (typeof value === "function") return value;
	if (!Number.isSafeInteger(value) || value < 0) {
		throw new RangeError(`padding must be a non-negative safe integer, got ${value}`);
	}
	return value;
}

function paddedSize(size: number, padding: Padding): number {
	const padded =
		typeof padding === "function"
			? padding(size)
			: padding === 0
				? size
				: size + ((padding - (size % padding)) % padding);
	if (!Number.isSafeInteger(padded) || padded < size) {
		throw new RangeError(`padding must return a safe integer >= ${size}, got ${padded}`);
	}
	return padded;
}

/** Padmé from Nikitin et al., PURBs (2019). Accepts non-negative safe integer sizes. */
export function padme(size: number): number {
	if (!Number.isSafeInteger(size) || size < 0)
		throw new RangeError("size must be a non-negative safe integer");
	if (size < 2) return size;
	// Integer division avoids log2 rounding up just below powers of two.
	let exponent = 0;
	for (let n = size; n >= 2; n = Math.floor(n / 2)) exponent++;
	const significant = Math.floor(Math.log2(exponent)) + 1;
	const multiple = 2 ** (exponent - significant);
	const padded = size + ((multiple - (size % multiple)) % multiple);
	if (!Number.isSafeInteger(padded))
		throw new RangeError("padded size exceeds the safe integer range");
	return padded;
}

/** Create a nondecreasing Padmé policy with a minimum total size. */
export function padmeWithFloor(min: number): (size: number) => number {
	if (!Number.isSafeInteger(min) || min < 0)
		throw new RangeError("min must be a non-negative safe integer");
	return (size) => Math.max(min, padme(size));
}
