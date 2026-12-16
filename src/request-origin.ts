import { InvalidMessageError } from "./errors";

function origin(scheme: string, authority: string): string {
	if (authority === "" || /[/\\?#@,\s]/.test(authority)) {
		throw new InvalidMessageError("Invalid authority");
	}
	return `${scheme}://${authority}`;
}

/** Resolve an omitted BHTTP authority and check any Host using the scheme's default port. */
export function requestOrigin(scheme: string, authority: string, headers: Headers): string {
	const host = headers.get("host");
	authority ||= host ?? "";
	const result = origin(scheme, authority);
	if (host === null || host === authority) return result;

	try {
		if (new URL(origin(scheme, host)).host.toLowerCase() !== new URL(result).host.toLowerCase()) {
			throw new InvalidMessageError("Host header does not match request authority");
		}
	} catch (cause) {
		if (!(cause instanceof TypeError)) throw cause;
		throw new InvalidMessageError("Invalid authority", { cause });
	}
	return result;
}
