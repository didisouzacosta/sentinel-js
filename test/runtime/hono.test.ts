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

	it('falls back to an instance still running when the most recent one closes', async () => {
		const { fetch, requests } = fakeFetch();
		NodeSentinel.start({ dsn: DSN, fetch, captureUnhandled: false });
		Sentinel.start({ dsn: DSN, fetch: fakeFetch().fetch });
		await Sentinel.close(0);
		const hono = new Hono();
		hono.use('*', sentinel());
		hono.get('/boom', () => {
			throw new Error('boom');
		});
		await hono.request('/boom');
		await NodeSentinel.flush(1000);
		expect(eventOf(requests[0]?.body ?? '').platform).toBe('node');
	});

	it('captures a 5xx HTTPException and non-Error throws (rethrown to Hono)', async () => {
		const { fetch, requests } = fakeFetch();
		NodeSentinel.start({ dsn: DSN, fetch, captureUnhandled: false });
		const hono = new Hono();
		hono.use('*', sentinel());
		hono.get('/unavailable', () => {
			throw new HTTPException(503, { message: 'maintenance' });
		});
		hono.get('/string', () => {
			throw 'plain string';
		});
		hono.onError((error, c) =>
			error instanceof HTTPException ? error.getResponse() : c.text('x', 500),
		);
		expect((await hono.request('/unavailable')).status).toBe(503);
		await expect(Promise.resolve(hono.request('/string'))).rejects.toBe('plain string');
		await NodeSentinel.flush(1000);
		const values = requests.map(
			(r) => (eventOf(r.body).exception as { values: Array<{ value: string }> }).values[0]?.value,
		);
		expect(values).toEqual(['maintenance', 'plain string']);
	});

	it('is not captured twice when withSentinel wraps the same app', async () => {
		const { withSentinel } = await import('../../src/runtime/cloudflare.ts');
		const { fetch, requests } = fakeFetch();
		const hono = new Hono();
		hono.use('*', sentinel());
		hono.get('/boom', () => {
			throw new Error('once');
		});
		hono.onError((error) => {
			throw error; // rethrown out of app.fetch, so the wrapper sees the same object
		});
		const worker = withSentinel({ dsn: DSN, fetch }, { fetch: hono.fetch });
		const pending: Array<Promise<unknown>> = [];
		await expect(
			worker.fetch?.(
				new Request('https://a.example/boom'),
				{},
				{ waitUntil: (p) => pending.push(p) },
			),
		).rejects.toThrow('once');
		await Promise.all(pending);
		expect(requests).toHaveLength(1);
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
