import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { createSentinel } from '../src/core/sentinel.ts';
import { eventOf, FakeClock, fakeFetch, settle } from './support/fakes.ts';

/**
 * AC2: the envelope the SDK sends for a handled error, byte for byte. The
 * sentinel-lab repository keeps an identical copy
 * (`packages/workers-sentinel/test/fixtures/sentinel-js-handled-error.envelope`)
 * and checks that the server accepts it with the expected title, level,
 * platform and culprit. Change both together.
 *
 * Re-record with `RECORD_FIXTURES=1 npm test -- contract`.
 */
const FIXTURE = new URL('./fixtures/handled-error.envelope', import.meta.url);

class PaymentError extends Error {
	constructor(message: string) {
		super(message);
		this.name = 'PaymentError';
	}
}

async function contractEnvelope(): Promise<string> {
	const clock = new FakeClock(Date.parse('2026-11-30T12:00:00.000Z'));
	const { fetch, requests } = fakeFetch();
	const sentinel = createSentinel(
		{
			platform: 'node',
			contexts: () => ({ runtime: { name: 'node', version: '22.12.0' }, os: { name: 'linux' } }),
			normalizeFilename: (path) => (path.startsWith('/app/') ? path.slice('/app/'.length) : path),
		},
		{ clock, fetch, newEventId: () => '5e3f1c2a9b8d4e7f8a6b5c4d3e2f1a0b' },
	);
	sentinel.start({ dsn: 'https://contractkey@sentinel.example.com/1', release: 'shop-api@1.4.0' });
	sentinel.setTag('route', '/orders/:id');
	sentinel.setUser({ id: 'business_42' });
	sentinel.addBreadcrumb({ category: 'db', message: 'select order', level: 'info' });

	const error = new PaymentError('Card declined');
	error.stack = [
		'PaymentError: Card declined',
		'    at CheckoutService.pay (/app/src/checkout.ts:42:11)',
		'    at async handleOrder (/app/src/routes/orders.ts:17:5)',
		'    at async /app/node_modules/hono/dist/hono-base.js:301:25',
	].join('\n');
	sentinel.capture(error, {
		request: {
			url: 'https://api.example.com/orders/7?token=secret',
			method: 'POST',
			headers: { authorization: 'Bearer secret', 'content-type': 'application/json' },
		},
	});
	await settle();
	return requests[0]?.body ?? '';
}

describe('contract with the Sentinel server', () => {
	it('sends the recorded envelope byte for byte', async () => {
		const body = await contractEnvelope();
		if (process.env.RECORD_FIXTURES === '1' || !existsSync(FIXTURE)) writeFileSync(FIXTURE, body);
		expect(body).toBe(readFileSync(FIXTURE, 'utf8'));
	});

	it('carries what the server groups and titles by, and nothing private', async () => {
		const event = eventOf(await contractEnvelope());
		const exception = (event.exception as { values: Array<Record<string, unknown>> }).values[0];
		expect(exception).toMatchObject({ type: 'PaymentError', value: 'Card declined' });
		const frames =
			(exception?.stacktrace as { frames: Array<Record<string, unknown>> } | undefined)?.frames ??
			[];
		expect(frames.at(-1)).toMatchObject({
			function: 'CheckoutService.pay',
			filename: 'src/checkout.ts',
			lineno: 42,
			in_app: true,
		});
		expect(frames[0]).toMatchObject({ in_app: false });
		const raw = JSON.stringify(event);
		expect(raw).not.toContain('Bearer');
		expect(raw).not.toContain('token=secret');
		expect(event.user).toEqual({ id: 'business_42' });
	});
});
