import type { Dsn } from '../envelope/dsn.ts';
import { SDK_NAME, SDK_VERSION } from '../version.ts';
import { parseRetryAfter } from './retry-after.ts';

/** Default wait after a 429 without `Retry-After`, as in SentinelKit. */
export const DEFAULT_RATE_LIMIT_MS = 60_000;
/** A 429 never retries sooner than this, even with `Retry-After: 0` or a date in the past. */
export const MIN_RATE_LIMIT_MS = 1_000;
/** A send that takes longer is aborted (and retried later). */
export const REQUEST_TIMEOUT_MS = 10_000;

export type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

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
): Promise<SendResult> {
	let response: Response;
	try {
		response = await fetchFn(dsn.envelopeUrl, {
			method: 'POST',
			headers: {
				'Content-Type': 'application/x-sentry-envelope',
				'X-Sentry-Auth': authHeader(dsn),
			},
			body,
			signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
		});
	} catch {
		return { kind: 'retryLater' };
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
