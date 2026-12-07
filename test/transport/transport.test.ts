import { describe, expect, it } from 'vitest';
import { parseDsn } from '../../src/envelope/dsn.ts';
import { parseRetryAfter } from '../../src/transport/retry-after.ts';
import {
	DEFAULT_RATE_LIMIT_MS,
	KEEPALIVE_MAX_BYTES,
	releaseKeepalive,
	reserveKeepalive,
	sendEnvelope,
} from '../../src/transport/transport.ts';
import { SDK_VERSION } from '../../src/version.ts';
import { fakeFetch } from '../support/fakes.ts';

const parsed = parseDsn('https://pubkey@sentinel.example.com/4');
if (!parsed) throw new Error('test DSN must parse');
const dsn = parsed;
const now = () => Date.parse('2026-11-30T12:00:00.000Z');

describe('parseRetryAfter', () => {
	it('reads seconds and HTTP dates', () => {
		expect(parseRetryAfter('120', now())).toBe(120_000);
		expect(parseRetryAfter('Mon, 30 Nov 2026 12:00:30 GMT', now())).toBe(30_000);
		expect(parseRetryAfter('Mon, 30 Nov 2026 11:00:00 GMT', now())).toBe(0);
		expect(parseRetryAfter('soon', now())).toBeUndefined();
		expect(parseRetryAfter(null, now())).toBeUndefined();
	});
});

describe('sendEnvelope', () => {
	it('POSTs the envelope with the Sentry auth header', async () => {
		const { fetch, requests } = fakeFetch();
		expect(await sendEnvelope(fetch, dsn, 'body', now)).toEqual({ kind: 'accepted' });
		const [request] = requests;
		expect(request?.url).toBe('https://sentinel.example.com/api/4/envelope/');
		expect(request?.init.method).toBe('POST');
		expect(request?.init.headers).toEqual({
			'Content-Type': 'application/x-sentry-envelope',
			'X-Sentry-Auth': `Sentry sentry_version=7, sentry_client=sentinel.javascript/${SDK_VERSION}, sentry_key=pubkey`,
		});
		expect(request?.body).toBe('body');
	});

	it('keeps keepalive bodies within the 64 KiB budget for requests in flight', async () => {
		expect(reserveKeepalive(KEEPALIVE_MAX_BYTES - 10)).toBe(true);
		const { fetch, requests } = fakeFetch();
		await sendEnvelope(fetch, dsn, 'x'.repeat(100), now, 'simple');
		expect(requests[0]?.init.keepalive).toBe(false);
		releaseKeepalive(KEEPALIVE_MAX_BYTES - 10);
		await sendEnvelope(fetch, dsn, 'x'.repeat(100), now, 'simple');
		expect(requests[1]?.init.keepalive).toBe(true);
		expect(reserveKeepalive(KEEPALIVE_MAX_BYTES)).toBe(true); // released after the send
		releaseKeepalive(KEEPALIVE_MAX_BYTES);
	});

	it('sends without a timeout signal where AbortSignal.timeout is missing (Safari 15)', async () => {
		const original = AbortSignal.timeout;
		Object.defineProperty(AbortSignal, 'timeout', { value: undefined, configurable: true });
		try {
			const { fetch, requests } = fakeFetch();
			expect(await sendEnvelope(fetch, dsn, 'body', now, 'simple')).toEqual({ kind: 'accepted' });
			expect(requests[0]?.init.signal).toBeUndefined();
		} finally {
			Object.defineProperty(AbortSignal, 'timeout', { value: original, configurable: true });
		}
	});

	it.each([
		[
			new Response(null, { status: 429, headers: { 'Retry-After': '30' } }),
			{ kind: 'rateLimited', retryAfterMs: 30_000 },
		],
		[
			new Response(null, { status: 429 }),
			{ kind: 'rateLimited', retryAfterMs: DEFAULT_RATE_LIMIT_MS },
		],
		[
			new Response(null, { status: 429, headers: { 'Retry-After': '0' } }),
			{ kind: 'rateLimited', retryAfterMs: 1_000 },
		],
		[new Response(null, { status: 401 }), { kind: 'rejected', status: 401 }],
		[new Response(null, { status: 413 }), { kind: 'rejected', status: 413 }],
		[
			new Response(null, { status: 503, headers: { 'Retry-After': '5' } }),
			{ kind: 'retryLater', retryAfterMs: 5_000 },
		],
		[new Response(null, { status: 500 }), { kind: 'retryLater' }],
		[new TypeError('fetch failed'), { kind: 'retryLater' }],
	])('maps %o', async (answer, expected) => {
		const { fetch } = fakeFetch([answer]);
		expect(await sendEnvelope(fetch, dsn, 'body', now)).toEqual(expected);
	});
});
