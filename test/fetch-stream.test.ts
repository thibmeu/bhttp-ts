import { describe, expect, it } from "vitest";

import { BHttpDecoder } from "../src/decoder";
import { BHttpEncoder } from "../src/encoder";
import { InvalidMessageError, MessageLimitExceededError, NotSupportedError } from "../src/errors";
import { BHttpStreamDecoder } from "../src/stream-decoder";
import { BHttpRequestStreamEncoder, BHttpResponseStreamEncoder } from "../src/stream-encoder";
import { encodeVli } from "../src/vli";

import { collectBytes } from "./utils";

const supportsStreamingRequestBodies = await hasStreamingRequestBodies();

describe("Fetch streaming API", () => {
	it.skipIf(!supportsStreamingRequestBodies)("should round-trip a streaming Request", async () => {
		// Arrange
		const encoder = new BHttpEncoder();
		const decoder = new BHttpDecoder();
		const request = new Request("https://example.com/upload?q=1", {
			method: "POST",
			headers: { "x-test": "stream" },
			body: streamOf(new TextEncoder().encode("hello")),
			duplex: "half",
		} as RequestInit & { duplex: "half" });

		// Act
		const decoded = await decoder.decodeRequestStream(encoder.encodeRequestStream(request));

		// Assert
		expect(decoded.url).toBe("https://example.com/upload?q=1");
		expect(decoded.method).toBe("POST");
		expect(decoded.headers.get("x-test")).toBe("stream");
		expect(await decoded.text()).toBe("hello");
	});

	it("should round-trip a request with a non-HTTP URI scheme in both framings", async () => {
		const request = new Request("web+demo://example.com/path?q=1");
		const encoder = new BHttpEncoder();
		const decoder = new BHttpDecoder();

		expect(decoder.decodeRequest(await encoder.encodeRequest(request)).url).toBe(request.url);
		const streamed = await decoder.decodeRequestStream(encoder.encodeRequestStream(request));
		expect(streamed.url).toBe(request.url);
	});

	it.each([
		["http", "example.com", "EXAMPLE.COM:80"],
		["web+demo", "Example.com:8080", "example.com:8080"],
	])("accepts an equivalent Host for %s requests", async (scheme, authority, host) => {
		const bytes = requestPreamble("GET", scheme, authority, host);
		const expected = `${scheme}://${authority}/`;
		const decoder = new BHttpDecoder();
		expect(decoder.decodeRequest(bytes).url).toBe(expected);
		expect((await decoder.decodeRequestStream(streamOf(bytes))).url).toBe(expected);

		const request = new Request(expected, { headers: { host } });
		const encoder = new BHttpEncoder();
		expect(decoder.decodeRequest(await encoder.encodeRequest(request)).url).toBe(expected);
		expect((await decoder.decodeRequestStream(encoder.encodeRequestStream(request))).url).toBe(
			expected,
		);
	});

	// Browsers discard Host on Request construction.
	const supportsHost = new Request("https://example.com/", {
		headers: { host: "other.test" },
	}).headers.has("host");
	it
		.skipIf(!supportsHost)
		.each(["other.test", "example.com:8443", "example.com/path", "example.com:invalid", ""])(
		"rejects invalid Host %j before consuming the request body",
		async (host) => {
			const request = new Request("https://example.com/", {
				method: "POST",
				headers: { host },
				body: "hello",
			});
			const encoder = new BHttpEncoder();
			await expect(encoder.encodeRequest(request)).rejects.toThrow(InvalidMessageError);
			expect(() => encoder.encodeRequestStream(request)).toThrow(InvalidMessageError);
			expect(await request.text()).toBe("hello");
		},
	);

	it.each(["file:///tmp/example.txt", "web+demo:/path", "web+demo://example.com"])(
		"rejects unsupported Fetch request targets during encoding (%s)",
		async (url) => {
			const encoder = new BHttpEncoder();
			const request = new Request(url);
			await expect(encoder.encodeRequest(request)).rejects.toThrow(NotSupportedError);
			expect(() => encoder.encodeRequestStream(request)).toThrow(NotSupportedError);
		},
	);

	it("should round-trip a streaming Response", async () => {
		// Arrange
		const encoder = new BHttpEncoder();
		const decoder = new BHttpDecoder();
		const response = new Response(streamOf(new TextEncoder().encode("hello")), {
			status: 201,
			headers: { "x-test": "stream" },
		});

		// Act
		const decoded = await decoder.decodeResponseStream(encoder.encodeResponseStream(response));

		// Assert
		expect(decoded.status).toBe(201);
		expect(decoded.headers.get("x-test")).toBe("stream");
		expect(await decoded.text()).toBe("hello");
	});

	it.skipIf(!supportsStreamingRequestBodies)(
		"should keep encoding read-ahead bounded and propagate cancellation",
		async () => {
			// Arrange
			const source = finiteBody(100);
			const request = new Request("https://example.com/upload", {
				method: "POST",
				body: source.stream,
				duplex: "half",
			} as RequestInit & { duplex: "half" });

			// Act
			const encoded = new BHttpEncoder().encodeRequestStream(request);
			await new Promise((resolve) => setTimeout(resolve, 50));

			// Assert
			expect(source.pulls).toBeLessThanOrEqual(2);
			await encoded.cancel("consumer stopped");
			expect(source.cancelled).toBe(true);
		},
	);

	it.skipIf(!supportsStreamingRequestBodies)(
		"should keep decoding read-ahead bounded and propagate cancellation",
		async () => {
			// Arrange
			const encoder = new BHttpRequestStreamEncoder();
			const preamble = encoder.encodePreamble(
				"POST",
				"https",
				"example.com",
				"/upload",
				new Headers(),
			);
			const source = framedBody(preamble, encoder, 100);

			// Act
			const request = await new BHttpDecoder().decodeRequestStream(source.stream);
			await new Promise((resolve) => setTimeout(resolve, 50));

			// Assert
			expect(source.pulls).toBeLessThanOrEqual(3);
			await request.body?.cancel("consumer stopped");
			expect(source.cancelled).toBe(true);
		},
	);

	it.each([
		["GET request", () => requestPreamble("GET")],
		["HEAD request", () => requestPreamble("HEAD")],
		["204 response", () => responsePreamble(204)],
		["205 response", () => responsePreamble(205)],
		["304 response", () => responsePreamble(304)],
	])("should validate the complete input for a bodyless %s", async (name, preamble) => {
		const decode = (stream: ReadableStream<Uint8Array>) =>
			name.endsWith("request")
				? new BHttpDecoder().decodeRequestStream(stream)
				: new BHttpDecoder().decodeResponseStream(stream);
		for (const suffix of [[0, 0, 0], [], [0, 0, 255], [1], [0, 1, 120]]) {
			const bytes = new Uint8Array([...preamble(), ...suffix]);
			// Check every split, including the boundary immediately after headers.
			for (let split = 0; split <= bytes.length; split++) {
				let index = 0;
				const chunks = [bytes.subarray(0, split), bytes.subarray(split)];
				const stream = new ReadableStream<Uint8Array>({
					pull(controller) {
						if (index < chunks.length) controller.enqueue(chunks[index++]);
						else controller.close();
					},
				});
				if (suffix.length === 0 || suffix.every((byte) => byte === 0)) {
					expect((await decode(stream)).body ?? null).toBeNull();
				} else {
					await expect(decode(stream)).rejects.toThrow();
				}
				expect(stream.locked).toBe(false);
			}
		}
	});

	it("should preserve validation errors when upstream cancellation fails", async () => {
		let pulls = 0;
		let cancelled = false;
		const stream = new ReadableStream<Uint8Array>({
			pull(controller) {
				controller.enqueue(pulls++ === 0 ? responsePreamble(204) : Uint8Array.of(0, 0, 255));
			},
			cancel() {
				cancelled = true;
				throw new Error("cleanup failed");
			},
		});
		await expect(new BHttpDecoder().decodeResponseStream(stream)).rejects.toThrow(
			"Invalid padding data",
		);
		expect(cancelled).toBe(true);
		expect(stream.locked).toBe(false);
	});

	it.each([
		[204, 1],
		[205, 3],
		[304, 1],
		[304, 3],
	])(
		"rejects content on a %i response in framing %i at its length prefix",
		async (status, framing) => {
			const preamble = responsePreamble(status);
			preamble[0] = framing;
			const bytes = Uint8Array.of(...preamble, 1, 120, 0, 0);
			const decoder = new BHttpDecoder();
			const error = "204, 205, and 304 responses cannot have content";
			expect(() => decoder.decodeResponse(bytes)).toThrow(error);
			const raw = new BHttpStreamDecoder();
			expect(raw.push(bytes)).toContainEqual({ type: "content", data: Uint8Array.of(120) });
			raw.end();
			const source = bodylessMessage(bytes.subarray(0, preamble.length + 1));
			await expect(decoder.decodeResponseStream(source.stream)).rejects.toThrow(error);
			expect(source.cancelled).toBe(true);
			expect(source.stream.locked).toBe(false);
		},
	);

	it.each([
		["CONNECT request", () => requestPreamble("CONNECT")],
		["invalid scheme request", () => requestPreamble("GET", "1https")],
		["invalid authority request", () => requestPreamble("GET", "https", ":80")],
		["mismatched Host request", () => requestPreamble("GET", "https", "example.com", "other.test")],
		[
			"invalid header name request",
			() =>
				Uint8Array.of(
					...requestPreamble("GET").subarray(0, -1),
					5,
					104,
					111,
					0xad,
					115,
					116,
					1,
					120,
					0,
				),
		],
		["invalid response status", invalidResponsePreamble],
	])("should classify and cancel invalid input for a %s", async (name, preamble) => {
		const bytes = preamble();
		const source = bodylessMessage(bytes);
		const decoder = new BHttpDecoder();
		if (name.endsWith("request")) {
			expect(() => decoder.decodeRequest(bytes)).toThrow(InvalidMessageError);
			await expect(decoder.decodeRequestStream(source.stream)).rejects.toThrow(InvalidMessageError);
		} else {
			await expect(decoder.decodeResponseStream(source.stream)).rejects.toThrow(
				InvalidMessageError,
			);
		}
		expect(source.cancelled).toBe(true);
		expect(source.stream.locked).toBe(false);
	});

	it("should reject GET content and cancel when the first content chunk is already available", async () => {
		const encoder = new BHttpRequestStreamEncoder();
		const preamble = encoder.encodePreamble("GET", "https", "example.com", "/", new Headers());
		const source = framedBody(preamble, encoder, 100);
		const decoder = new BHttpDecoder();

		// The same preamble works with either framing because the field section is empty.
		for (const framing of [0, 2]) {
			const bytes = Uint8Array.of(framing, ...preamble.subarray(1), 1, 120, 0, 0);
			expect(() => decoder.decodeRequest(bytes)).toThrow(
				"GET and HEAD requests cannot have content",
			);
			expect(new BHttpStreamDecoder().push(bytes)).toContainEqual({
				type: "content",
				data: Uint8Array.of(120),
			});
		}
		await expect(decoder.decodeRequestStream(source.stream)).rejects.toThrow(InvalidMessageError);
		expect(source.cancelled).toBe(true);
		expect(source.stream.locked).toBe(false);
		expect(source.pulls).toBeLessThanOrEqual(3);
	});

	it.each([
		["GET", 0],
		["head", 0],
		["get", 2],
		["HEAD", 2],
	])("rejects %s content as soon as its length arrives in framing %i", async (method, framing) => {
		const preamble = requestPreamble(method);
		// An empty header section is encoded as zero in both framings.
		preamble[0] = framing;
		const contentLength = encodeVli(64);
		const chunks = [preamble, contentLength.subarray(0, 1), contentLength.subarray(1)];
		let cancelled = false;
		const stream = new ReadableStream<Uint8Array>(
			{
				pull(controller) {
					const chunk = chunks.shift();
					if (chunk === undefined) throw new Error("Read past the content length");
					controller.enqueue(chunk);
				},
				cancel() {
					cancelled = true;
				},
			},
			{ highWaterMark: 0 },
		);

		await expect(new BHttpDecoder().decodeRequestStream(stream)).rejects.toThrow(
			"GET and HEAD requests cannot have content",
		);
		expect(cancelled).toBe(true);
		expect(stream.locked).toBe(false);
	});

	it("should reject a response when a request is expected", async () => {
		// Arrange
		const encoded = new BHttpEncoder().encodeResponseStream(new Response("wrong kind"));

		// Act / Assert
		await expect(new BHttpDecoder().decodeRequestStream(encoded)).rejects.toThrow(
			"Expected a BHTTP request",
		);
	});

	it("should cancel malformed input", async () => {
		// Arrange
		let cancelled = false;
		const source = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(new Uint8Array([0x04]));
			},
			cancel() {
				cancelled = true;
			},
		});

		// Act / Assert
		await expect(new BHttpDecoder().decodeRequestStream(source)).rejects.toThrow(
			"Invalid framing indicator",
		);
		expect(cancelled).toBe(true);
	});
});

// Helpers

async function hasStreamingRequestBodies(): Promise<boolean> {
	const expected = "streaming-request-body";
	try {
		const request = new Request("https://example.com/upload", {
			method: "POST",
			body: streamOf(new TextEncoder().encode(expected)),
			duplex: "half",
		} as RequestInit & { duplex: "half" });
		return (await request.text()) === expected;
	} catch {
		return false;
	}
}

function streamOf(bytes: Uint8Array): ReadableStream<Uint8Array> {
	return new ReadableStream({
		start(controller) {
			controller.enqueue(bytes);
			controller.close();
		},
	});
}

function finiteBody(totalChunks: number) {
	let pulls = 0;
	let cancelled = false;
	return {
		stream: new ReadableStream<Uint8Array>({
			pull(controller) {
				if (pulls === totalChunks) return controller.close();
				pulls++;
				controller.enqueue(new Uint8Array(64 * 1024));
			},
			cancel() {
				cancelled = true;
			},
		}),
		get pulls() {
			return pulls;
		},
		get cancelled() {
			return cancelled;
		},
	};
}

function framedBody(preamble: Uint8Array, encoder: BHttpRequestStreamEncoder, totalChunks: number) {
	let pulls = 0;
	let cancelled = false;
	return {
		stream: new ReadableStream<Uint8Array>({
			pull(controller) {
				if (pulls === 0) controller.enqueue(preamble);
				else if (pulls <= totalChunks) {
					controller.enqueue(encoder.encodeContentChunk(new Uint8Array(64 * 1024)));
				} else controller.enqueue(encoder.encodeEnd());
				pulls++;
			},
			cancel() {
				cancelled = true;
			},
		}),
		get pulls() {
			return pulls;
		},
		get cancelled() {
			return cancelled;
		},
	};
}

function requestPreamble(
	method: string,
	scheme = "https",
	authority = "example.com",
	host?: string,
): Uint8Array {
	return new BHttpRequestStreamEncoder().encodePreamble(
		method,
		scheme,
		authority,
		"/",
		new Headers(host === undefined ? {} : { host }),
	);
}

function responsePreamble(status: number): Uint8Array {
	return new BHttpResponseStreamEncoder().encodePreamble(status, new Headers());
}

function invalidResponsePreamble(): Uint8Array {
	// Indeterminate response, final status 700, empty headers.
	return new Uint8Array([3, 0x42, 0xbc, 0]);
}

function bodylessMessage(preamble: Uint8Array, cancelError?: Error) {
	let pulls = 0;
	let cancelled = false;
	return {
		stream: new ReadableStream<Uint8Array>({
			pull(controller) {
				controller.enqueue(pulls++ === 0 ? preamble : new Uint8Array([1, 0]));
			},
			cancel() {
				cancelled = true;
				if (cancelError !== undefined) throw cancelError;
			},
		}),
		get cancelled() {
			return cancelled;
		},
	};
}

describe("streaming padding", () => {
	it("should emit bounded padding and allow cancellation before allocating it all", async () => {
		const stream = new BHttpEncoder().encodeResponseStream(new Response("hello"), {
			padding: Number.MAX_SAFE_INTEGER,
		});
		const reader = stream.getReader();
		try {
			for (;;) {
				const { done, value } = await reader.read();
				expect(done).toBe(false);
				if (done) throw new Error("Stream ended before padding");
				expect(value.length).toBeLessThanOrEqual(16_384);
				if (value.length === 16_384) {
					expect(value).toEqual(new Uint8Array(16_384));
					break;
				}
			}
		} finally {
			await reader.cancel();
		}
	});

	it("should cancel the input when its padded size exceeds the limit", async () => {
		let reason: unknown;
		const body = new ReadableStream<Uint8Array>({
			pull(controller) {
				controller.enqueue(new Uint8Array(1024));
			},
			cancel(error) {
				reason = error;
			},
		});
		const encoded = new BHttpEncoder().encodeResponseStream(new Response(body), {
			padding: 1024,
			maxMessageSize: 1024,
		});
		await expect(collectBytes(encoded)).rejects.toBeInstanceOf(MessageLimitExceededError);
		expect(reason).toBeInstanceOf(MessageLimitExceededError);
		expect(body.locked).toBe(false);
	});

	it("should reject invalid padding before locking the body", () => {
		const response = new Response(streamOf(new Uint8Array([1])));
		expect(() => new BHttpEncoder().encodeResponseStream(response, { padding: -1 })).toThrow(
			RangeError,
		);
		expect(response.body?.locked).toBe(false);
	});
});
