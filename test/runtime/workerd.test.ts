import { describe, expect, it } from 'vitest';
import { SDK_NAME, SDK_VERSION } from '../../src/index.ts';

/** Runs inside workerd (vitest.workers.config.ts): the SDK must load there without nodejs_compat. */
describe('Cloudflare Workers runtime', () => {
	it('loads the SDK in workerd', () => {
		expect(navigator.userAgent).toBe('Cloudflare-Workers');
		expect(SDK_NAME).toBe('sentinel.javascript');
		expect(SDK_VERSION).toMatch(/^\d+\.\d+\.\d+/);
	});

	it('has the web APIs the SDK relies on', () => {
		expect(typeof fetch).toBe('function');
		expect(typeof crypto.randomUUID).toBe('function');
		expect(typeof TextEncoder).toBe('function');
		expect(typeof AbortSignal.timeout).toBe('function');
	});
});

describe('withSentinel and the Hono middleware inside workerd', () => {
	it('captures a Hono handler error and sends it through waitUntil', async () => {
		const { Hono } = await import('hono');
		const { Sentinel, withSentinel } = await import('../../src/runtime/cloudflare.ts');
		const { sentinel } = await import('../../src/runtime/hono.ts');
		const bodies: string[] = [];
		const fetchStub = async (_url: string, init: RequestInit) => {
			bodies.push(String(init.body));
			return new Response('{}', { status: 200 });
		};
		const app = new Hono<{ Bindings: { SENTINEL_DSN: string } }>();
		app.use('*', sentinel());
		app.get('/orders/:id', () => {
			throw new Error('from a worker');
		});
		const worker = withSentinel(
			(env: { SENTINEL_DSN: string }) => ({ dsn: env.SENTINEL_DSN, fetch: fetchStub }),
			{
				fetch: (
					request: Request,
					env: { SENTINEL_DSN: string },
					ctx: { waitUntil(p: Promise<unknown>): void },
				) => app.fetch(request, env, ctx as never),
			},
		);
		const pending: Array<Promise<unknown>> = [];
		const ctx = {
			waitUntil: (p: Promise<unknown>) => pending.push(p),
			passThroughOnException() {},
			props: {},
		};
		const response = await worker.fetch?.(
			new Request('https://api.example.com/orders/9', { headers: { 'x-request-id': 'w-1' } }),
			{ SENTINEL_DSN: 'https://k@sentinel.example.com/3' },
			ctx,
		);
		expect(response?.status).toBe(500);
		await Promise.all(pending);
		expect(bodies).toHaveLength(1);
		const event = JSON.parse(bodies[0]?.split('\n')[2] ?? '{}');
		expect(event.tags).toEqual({ method: 'GET', route: '/orders/:id', request_id: 'w-1' });
		expect(event.platform).toBe('javascript');
		await Sentinel.close(0);
	});
});
