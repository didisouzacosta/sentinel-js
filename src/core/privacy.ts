import type { RequestInfo } from '../model/event.ts';

/**
 * Headers kept in events: an allowlist, so credentials and client IPs never
 * leave the app, whatever the platform calls them (D7, R6). Anything else
 * (Authorization, cookies, API keys, X-Forwarded-For, Fly-Client-IP, …) is
 * dropped. Add more in `beforeSend` if you need them.
 */
export const ALLOWED_HEADERS = new Set([
	'accept',
	'accept-encoding',
	'accept-language',
	'cache-control',
	'content-encoding',
	'content-length',
	'content-type',
	'host',
	'origin',
	'referer',
	'user-agent',
	'x-request-id',
	'x-correlation-id',
	'cf-ray',
	'x-forwarded-proto',
	'x-forwarded-host',
]);

const SECRET_PARAM =
	/secret|token|key|password|passwd|pwd|credential|auth|signature|sig|session|jwt/i;
/** One-time values in OAuth/OIDC callbacks and sign-in links; whole names only (`zipcode` is fine). */
const ONE_TIME_PARAM = /^(?:code|otp|ticket|nonce)$/i;
const FILTERED = '[Filtered]';
const MAX_HEADER_VALUE = 1000;

export interface RequestInput {
	url?: string | URL;
	method?: string;
	headers?: Headers | Record<string, string | string[] | undefined>;
}

/** A URL without user info and fragment, with secret-looking query values masked. */
export function sanitizeUrl(raw: string | URL): string | undefined {
	let url: URL;
	try {
		url = new URL(String(raw));
	} catch {
		return undefined;
	}
	url.username = '';
	url.password = '';
	url.hash = '';
	for (const key of [...new Set(url.searchParams.keys())]) {
		if (SECRET_PARAM.test(key) || ONE_TIME_PARAM.test(key)) url.searchParams.set(key, FILTERED);
	}
	return url.toString();
}

function headerEntries(headers: RequestInput['headers']): Array<[string, string]> {
	if (!headers) return [];
	if (typeof Headers !== 'undefined' && headers instanceof Headers) return [...headers.entries()];
	const entries: Array<[string, string]> = [];
	for (const [key, value] of Object.entries(headers)) {
		if (value === undefined) continue;
		entries.push([key, Array.isArray(value) ? value.join(', ') : String(value)]);
	}
	return entries;
}

/**
 * The request part of an event: URL (sanitized), method and the allowlisted
 * headers. Never the body, credentials, cookies or the client IP (D7, R6).
 */
export function sanitizeRequest(input: RequestInput): RequestInfo {
	const request: RequestInfo = {};
	if (input.url !== undefined) {
		const url = sanitizeUrl(input.url);
		if (url) request.url = url;
	}
	if (typeof input.method === 'string' && input.method) request.method = input.method.toUpperCase();
	const headers: Record<string, string> = {};
	for (const [key, value] of headerEntries(input.headers)) {
		const name = key.toLowerCase();
		if (!ALLOWED_HEADERS.has(name)) continue;
		const safe = name === 'referer' || name === 'origin' ? (sanitizeUrl(value) ?? '') : value;
		if (safe === '') continue;
		headers[name] = safe.length > MAX_HEADER_VALUE ? safe.slice(0, MAX_HEADER_VALUE) : safe;
	}
	if (Object.keys(headers).length > 0) request.headers = headers;
	return request;
}
