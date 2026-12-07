import type { Dsn } from '../envelope/dsn.ts';
import { SDK_NAME, SDK_VERSION } from '../version.ts';
import { parseRetryAfter } from './retry-after.ts';

/** Default wait after a 429 without `Retry-After`, as in SentinelKit. */
export const DEFAULT_RATE_LIMIT_MS = 60_000;
/** A 429 never retries sooner than this, even with `Retry-After: 0` or a date in the past. */
export const MIN_RATE_LIMIT_MS = 1_000;
/** A send that takes longer is aborted (and retried later). */
export const REQUEST_TIMEOUT_MS = 10_000;

/**
 * `keepalive` lets a send finish after the page closes, but browsers cap the
 * bodies of all keepalive requests in flight at 64 KiB together; a larger
 * envelope goes as a normal request.
 */
export const KEEPALIVE_MAX_BYTES = 60_000;

let keepaliveBytesInFlight = 0;

/**
 * Reserves room for a `keepalive` body within the browser's 64 KiB limit for
 * all keepalive requests in flight. Over it, the browser would fail the
 * request; callers send without `keepalive` or keep the item instead.
 */
export function reserveKeepalive(bytes: number): boolean {
	if (keepaliveBytesInFlight + bytes > KEEPALIVE_MAX_BYTES) return false;
	keepaliveBytesInFlight += bytes;
	return true;
}

export function releaseKeepalive(bytes: number): void {
	keepaliveBytesInFlight = Math.max(0, keepaliveBytesInFlight - bytes);
}

export function byteLength(body: string): number {
	return encoder.encode(body).length;
}

export type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

/**
 * `auth-header` (servers): `X-Sentry-Auth` and the envelope content type.
 * `simple` (browsers): `text/plain` and no custom header, so there is no CORS
 * preflight; the DSN rides in the envelope header, no cookies are sent, and
 * small bodies use `keepalive`.
 */
export type RequestMode = 'auth-header' | 'simple';

const encoder = new TextEncoder();

export type SendResult =
	| { kind: 'accepted' }
	| { kind: 'rateLimited'; retryAfterMs: number }
	| { kind: 'rejected'; status: number }
	| { kind: 'retryLater'; retryAfterMs?: number };

export function authHeader(dsn: Dsn): string {
	return `Sentry sentry_version=7, sentry_client=${SDK_NAME}/${SDK_VERSION}, sentry_key=${dsn.publicKey}`;
}

async function discardBody(response: Response): Promise<void> {
	try {
		await response.body?.cancel();
	} catch {
		// the body may already be consumed or the stream closed
	}
}

/**
 * Sends one envelope and maps the answer (R7): 2xx accepted; 429 rate limited
 * (`Retry-After`, default 60 s); other 4xx rejected (dropped); 5xx and network
 * errors retried later. Never throws.
 */
export async function sendEnvelope(
	fetchFn: FetchLike,
	dsn: Dsn,
	body: string,
	now: () => number,
	mode: RequestMode = 'auth-header',
): Promise<SendResult> {
	let response: Response;
	let reserved = 0;
	try {
		let init: RequestInit;
		if (mode === 'simple') {
			const bytes = byteLength(body);
			const keepalive = reserveKeepalive(bytes);
			if (keepalive) reserved = bytes;
			// Browser-only fields; Workers' RequestInit type does not list them.
			init = {
				method: 'POST',
				headers: { 'Content-Type': 'text/plain;charset=UTF-8' },
				body,
				credentials: 'omit',
				keepalive,
			} as RequestInit;
		} else {
			init = {
				method: 'POST',
				headers: {
					'Content-Type': 'application/x-sentry-envelope',
					'X-Sentry-Auth': authHeader(dsn),
				},
				body,
			};
		}
		// Safari before 16 has no AbortSignal.timeout: send without one (the queue recovers a stuck send).
		if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
			init.signal = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
		}
		response = await fetchFn(dsn.envelopeUrl, init);
	} catch {
		return { kind: 'retryLater' };
	} finally {
		if (reserved > 0) releaseKeepalive(reserved);
	}
	await discardBody(response);
	const { status } = response;
	if (status >= 200 && status < 300) return { kind: 'accepted' };
	const retryAfter = parseRetryAfter(response.headers.get('Retry-After'), now());
	if (status === 429) {
		const wait = Math.max(MIN_RATE_LIMIT_MS, retryAfter ?? DEFAULT_RATE_LIMIT_MS);
		return { kind: 'rateLimited', retryAfterMs: wait };
	}
	if (status >= 400 && status < 500) return { kind: 'rejected', status };
	return retryAfter === undefined
		? { kind: 'retryLater' }
		: { kind: 'retryLater', retryAfterMs: retryAfter };
}
