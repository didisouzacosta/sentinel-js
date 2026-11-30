import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { requestId } from 'hono/request-id';
import { afterEach, describe, expect, it } from 'vitest';
import { Sentinel } from '../../src/runtime/cloudflare.ts';
import { sentinel } from '../../src/runtime/hono.ts';
import { Sentinel as NodeSentinel } from '../../src/runtime/node.ts';
import { eventOf, fakeFetch, settle } from '../support/fakes.ts';

/** R12: the Hono middleware with a real Hono app. */

const DSN = 'https://honokey@sentinel.example.com/5';

function app() {
	const hono = new Hono<{ Bindings: { SENTINEL_DSN?: string } }>();
	hono.use(
		'*',
		sentinel({
			start: (env: { SENTINEL_DSN: string }) => ({ dsn: env.SENTINEL_DSN, fetch: current }),
		}),
	);
	hono.get('/orders/:id', () => {
		throw new RangeError('order not found in shard');
	});
	hono.get('/missing', () => {
		throw new HTTPException(404, { message: 'nope' });
	});
	hono.get('/ok', (c) => c.text('ok'));
	hono.onError((error, c) => {
		if (error instanceof HTTPException) return error.getResponse();
		return c.text('internal error', 500);
	});
	return hono;
}

let current = fakeFetch().fetch;

afterEach(async () => {
	await Sentinel.close(0);
	await NodeSentinel.close(0);
});

describe('Hono middleware', () => {
	it('captures handler errors with route, method and request id, keeping the response', async () => {
		const { fetch, requests } = fakeFetch();
		current = fetch;
		const res = await app().request(
			'/orders/7?token=t',
			{ headers: { 'x-request-id': 'req-123', authorization: 'Bearer s' } },
			{ SENTINEL_DSN: DSN },
		);
		expect(res.status).toBe(500);
		expect(await res.text()).toBe('internal error');
		await Sentinel.flush(1000);
		const event = eventOf(requests[0]?.body ?? '');
		expect(event).toMatchObject({
			tags: { method: 'GET', route: '/orders/:id', request_id: 'req-123' },
			request: { method: 'GET', url: 'http://localhost/orders/7?token=%5BFiltered%5D' },
			exception: { values: [{ type: 'RangeError', mechanism: { type: 'hono', handled: false } }] },
		});
		expect(JSON.stringify(event)).not.toContain('Bearer');
	});

	it('ignores 4xx HTTPException and successful requests', async () => {
		const { fetch, requests } = fakeFetch();
		current = fetch;
		expect((await app().request('/missing', {}, { SENTINEL_DSN: DSN })).status).toBe(404);
		expect((await app().request('/ok', {}, { SENTINEL_DSN: DSN })).status).toBe(200);
		await settle();
		expect(requests).toHaveLength(0);
	});

	it('uses the instance the app started, and Hono requestId as the request id', async () => {
		const { fetch, requests } = fakeFetch();
		NodeSentinel.start({ dsn: DSN, fetch, captureUnhandled: false });
		const hono = new Hono();
		hono.use('*', requestId());
		hono.use('*', sentinel());
		hono.get('/boom', () => {
			throw new Error('boom');
		});
		await hono.request('/boom');
		await NodeSentinel.flush(1000);
		const event = eventOf(requests[0]?.body ?? '');
		expect(event.platform).toBe('node');
		expect((event.tags as Record<string, string>).request_id).toMatch(/[0-9a-f-]{36}/);
	});

	it('does nothing when the SDK was never started and no start option is given', async () => {
		const hono = new Hono();
		hono.use('*', sentinel());
		hono.get('/boom', () => {
			throw new Error('boom');
		});
		expect((await hono.request('/boom')).status).toBe(500);
		expect(Sentinel.isEnabled()).toBe(false);
	});
});
