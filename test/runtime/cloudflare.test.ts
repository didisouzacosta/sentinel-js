import { afterEach, describe, expect, it, vi } from 'vitest';
import { Sentinel, WORKER_FLUSH_MS, withSentinel } from '../../src/runtime/cloudflare.ts';
import { eventOf, fakeFetch, settle } from '../support/fakes.ts';

/** R11: the Worker wrapper, with a fake ExecutionContext and fetch. */

const DSN = 'https://workerkey@sentinel.example.com/3';

function fakeCtx() {
	const pending: Array<Promise<unknown>> = [];
	return {
		pending,
		waitUntil: vi.fn((promise: Promise<unknown>) => {
			pending.push(promise);
		}),
	};
}

afterEach(async () => {
	await Sentinel.close(0);
	vi.restoreAllMocks();
});

describe('withSentinel', () => {
	it('starts from env on the first request and passes responses through', async () => {
		const { fetch, requests } = fakeFetch();
		const worker = withSentinel(
			(env: { SENTINEL_DSN: string }) => ({ dsn: env.SENTINEL_DSN, fetch }),
			{
				fetch: () => new Response('ok'),
			},
		);
		const ctx = fakeCtx();
		const response = await worker.fetch?.(
			new Request('https://api.example.com/'),
			{ SENTINEL_DSN: DSN },
			ctx,
		);
		expect(await response?.text()).toBe('ok');
		expect(Sentinel.isEnabled()).toBe(true);
		expect(ctx.waitUntil).toHaveBeenCalledOnce();
		expect(requests).toHaveLength(0);
	});

	it('captures what fetch throws with the request, rethrows, and sends it through waitUntil', async () => {
		const { fetch, requests } = fakeFetch();
		const worker = withSentinel(
			{ dsn: DSN, fetch, release: 'api@2.0.0' },
			{
				fetch: async () => {
					throw new TypeError('db down');
				},
			},
		);
		const ctx = fakeCtx();
		const request = new Request('https://api.example.com/orders?token=t', {
			method: 'POST',
			headers: { authorization: 'Bearer s', 'user-agent': 'test' },
		});
		await expect(worker.fetch?.(request, {}, ctx)).rejects.toThrow('db down');
		expect(await ctx.pending[0]).toBe(true);
		const event = eventOf(requests[0]?.body ?? '');
		expect(event).toMatchObject({
			platform: 'javascript',
			release: 'api@2.0.0',
			contexts: { runtime: { name: 'cloudflare-workers' } },
			request: {
				url: 'https://api.example.com/orders?token=%5BFiltered%5D',
				method: 'POST',
				headers: { 'user-agent': 'test' },
			},
			exception: {
				values: [{ type: 'TypeError', mechanism: { type: 'cloudflare', handled: false } }],
			},
		});
	});

	it('tags scheduled and queue failures', async () => {
		const { fetch, requests } = fakeFetch();
		const worker = withSentinel(
			{ dsn: DSN, fetch },
			{
				scheduled: () => {
					throw new Error('cron failed');
				},
				queue: () => {
					throw new Error('queue failed');
				},
			},
		);
		const ctx = fakeCtx();
		await expect(
			worker.scheduled?.({ cron: '0 3 * * *', scheduledTime: 0 }, {}, ctx),
		).rejects.toThrow();
		await expect(worker.queue?.({ queue: 'emails' }, {}, ctx)).rejects.toThrow();
		await Promise.all(ctx.pending);
		expect(requests.map((r) => eventOf(r.body).tags)).toEqual([
			{ cron: '0 3 * * *' },
			{ queue: 'emails' },
		]);
	});

	it('keeps other handler members reachable, with this bound to the handler', async () => {
		class App {
			#name = 'email handler';
			mode = 'live';
			fetch() {
				return new Response(this.#name);
			}
			email() {
				return this.#name;
			}
		}
		const app = new App();
		const worker = withSentinel({ dsn: DSN }, app);
		expect(worker.email()).toBe('email handler');
		worker.mode = 'test'; // writes to existing members go through to the handler
		expect(app.mode).toBe('test');
		const response = await worker.fetch?.(new Request('https://a.example/'), {}, fakeCtx());
		expect(await response?.text()).toBe('email handler');
	});

	it('does not retry an outage on every request', async () => {
		vi.spyOn(console, 'warn').mockImplementation(() => {});
		const { fetch, requests } = fakeFetch([new Response(null, { status: 503 })]);
		const worker = withSentinel(
			{ dsn: DSN, fetch },
			{
				fetch: async () => {
					throw new Error('boom');
				},
			},
		);
		const first = fakeCtx();
		await expect(worker.fetch?.(new Request('https://a.example/'), {}, first)).rejects.toThrow();
		expect(await first.pending[0]).toBe(false); // 503: in backoff now
		const second = fakeCtx();
		const ok = withSentinel({ dsn: DSN, fetch }, { fetch: () => new Response('ok') });
		await ok.fetch?.(new Request('https://a.example/'), {}, second);
		expect(await second.pending[0]).toBe(false); // settles at once, no new attempt
		await settle();
		expect(requests).toHaveLength(1);
	});

	it('keeps serving when the options function throws (missing binding)', async () => {
		vi.spyOn(console, 'warn').mockImplementation(() => {});
		const worker = withSentinel(
			(env: { SENTINEL_DSN?: string }) => ({ dsn: (env.SENTINEL_DSN as string).trim() }),
			{ fetch: () => new Response('still up') },
		);
		const response = await worker.fetch?.(new Request('https://a.example/'), {}, fakeCtx());
		expect(await response?.text()).toBe('still up');
		expect(Sentinel.isEnabled()).toBe(false);
	});

	it('gives waitUntil a bounded flush', () => {
		expect(WORKER_FLUSH_MS).toBeLessThanOrEqual(30_000);
	});
});
