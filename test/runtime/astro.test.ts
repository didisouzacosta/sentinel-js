import { afterEach, describe, expect, it, vi } from 'vitest';
import {
	BODY_WAIT_MS,
	clientScript,
	sentinel,
	sentinelMiddleware,
} from '../../src/runtime/astro.ts';
import { Sentinel } from '../../src/runtime/cloudflare.ts';
import { Sentinel as NodeSentinel } from '../../src/runtime/node.ts';
import { eventOf, fakeFetch, settle } from '../support/fakes.ts';

/** B2: the Astro integration (browser side) and middleware (server routes). */

const DSN = 'https://astrokey@sentinel.example.com/8';

afterEach(async () => {
	await Sentinel.close(0);
	await NodeSentinel.close(0);
	vi.restoreAllMocks();
});

function setup(options: Parameters<typeof sentinel>[0]) {
	const injected: Array<{ stage: string; content: string }> = [];
	const info: string[] = [];
	sentinel(options).hooks['astro:config:setup']({
		injectScript: (stage, content) => injected.push({ stage, content }),
		logger: { info: (message) => info.push(message) },
	});
	return { injected, info };
}

describe('Astro integration', () => {
	it('adds a page script that starts the browser SDK with the options as JSON', () => {
		const { injected } = setup({
			dsn: DSN,
			release: 'site@1.2.3',
			environment: 'staging',
			consent: 'required',
			breadcrumbs: { fetch: false },
		});
		expect(injected).toHaveLength(1);
		expect(injected[0]?.stage).toBe('page');
		expect(injected[0]?.content).toBe(
			[
				"import { Sentinel } from '@didisouzacosta/sentinel/browser';",
				`Sentinel.start({"dsn":"${DSN}","release":"site@1.2.3","environment":"staging","consent":"required","breadcrumbs":{"fetch":false}});`,
			].join('\n'),
		);
	});

	it('adds nothing without a DSN (local builds), and says so', () => {
		const { injected, info } = setup({ dsn: undefined });
		expect(injected).toHaveLength(0);
		expect(info[0]).toContain('no DSN');
		expect(setup({ dsn: '' }).injected).toHaveLength(0);
	});

	it('injects nothing when called without options (plain JS)', () => {
		const injected: string[] = [];
		(sentinel as () => ReturnType<typeof sentinel>)().hooks['astro:config:setup']({
			injectScript: (_stage, content) => injected.push(content),
		});
		expect(injected).toHaveLength(0);
	});

	it('refuses functions, which cannot reach the page', () => {
		const withHook = { dsn: DSN, beforeSend: (event: unknown) => event };
		expect(() => sentinel(withHook as never)).toThrow(/beforeSend/);
		expect(() => sentinel({ dsn: DSN, fetch: globalThis.fetch } as never)).toThrow(/fetch/);
	});

	it('keeps only page options: a server-only key never reaches the page', () => {
		const script = clientScript({ dsn: DSN, serverName: 'web-1' } as never);
		expect(script).not.toContain('serverName');
	});

	it('drops a legacy DSN secret so it never reaches the page', () => {
		const script = clientScript({ dsn: 'https://pub:s3cret@sentinel.example.com/8' });
		expect(script).not.toContain('s3cret');
		expect(script).toContain('"dsn":"https://pub@sentinel.example.com/8"');
	});

	it('escapes the options as JSON, so a value cannot break out of the call', () => {
		const script = clientScript({ dsn: DSN, release: "x'); alert(1); ('" });
		expect(script).toContain(`"release":"x'); alert(1); ('"`);
		const call = script.split('\n')[1] ?? '';
		const json = call.slice('Sentinel.start('.length, -');'.length);
		expect(JSON.parse(json).release).toBe("x'); alert(1); ('");
	});
});

interface Locals {
	cfContext?: { waitUntil(promise: Promise<unknown>): void };
}

function context(path: string, locals: unknown = {}, routePattern = '/orders/[id]') {
	return {
		request: new Request(`https://site.example.com${path}`, {
			headers: { authorization: 'Bearer secret', 'user-agent': 'test' },
		}),
		routePattern,
		locals,
	};
}

describe('Astro middleware', () => {
	it('captures what the route throws, with route and method, and throws it again', async () => {
		const { fetch, requests } = fakeFetch();
		const waits: Promise<unknown>[] = [];
		const locals: Locals = { cfContext: { waitUntil: (p) => waits.push(p) } };
		const onRequest = sentinelMiddleware({
			sentinel: Sentinel,
			start: () => ({ dsn: DSN, fetch }),
		});
		const error = new RangeError('order not found in shard');
		await expect(
			onRequest(context('/orders/7?token=t', locals), () => Promise.reject(error)),
		).rejects.toBe(error);
		expect(waits).toHaveLength(1);
		await Promise.all(waits);
		const event = eventOf(requests[0]?.body ?? '');
		expect(event).toMatchObject({
			tags: { method: 'GET', route: '/orders/[id]' },
			request: { method: 'GET', url: 'https://site.example.com/orders/7?token=%5BFiltered%5D' },
			exception: {
				values: [{ type: 'RangeError', mechanism: { type: 'astro', handled: false } }],
			},
		});
		expect(JSON.stringify(event)).not.toContain('Bearer');
	});

	it('passes responses through untouched and sends nothing', async () => {
		const { fetch, requests } = fakeFetch();
		const onRequest = sentinelMiddleware({
			sentinel: Sentinel,
			start: () => ({ dsn: DSN, fetch }),
		});
		const response = new Response('ok', { status: 201 });
		expect(await onRequest(context('/'), () => Promise.resolve(response))).toBe(response);
		await settle();
		expect(requests).toHaveLength(0);
	});

	it('starts once, from the first request', async () => {
		const start = vi.fn(() => ({ dsn: DSN, fetch: fakeFetch().fetch }));
		const onRequest = sentinelMiddleware({ sentinel: Sentinel, start });
		const ok = () => Promise.resolve(new Response('ok'));
		await onRequest(context('/'), ok);
		await onRequest(context('/'), ok);
		expect(start).toHaveBeenCalledTimes(1);
		expect(Sentinel.isEnabled()).toBe(true);
	});

	it('stays off, and keeps serving, when the start function throws', async () => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		const start = vi.fn(() => {
			throw new Error('SENTINEL_DSN is not set');
		});
		const onRequest = sentinelMiddleware({ sentinel: Sentinel, start });
		const error = new Error('boom');
		await expect(onRequest(context('/'), () => Promise.reject(error))).rejects.toBe(error);
		await onRequest(context('/'), () => Promise.resolve(new Response('ok')));
		expect(start).toHaveBeenCalledTimes(1);
		expect(warn).toHaveBeenCalledTimes(1);
		expect(Sentinel.isEnabled()).toBe(false);
	});

	it('tries the start once when it is refused (no DSN), not on every request', async () => {
		vi.spyOn(console, 'warn').mockImplementation(() => {});
		const start = vi.fn(() => ({ dsn: undefined }));
		const onRequest = sentinelMiddleware({ sentinel: Sentinel, start });
		const ok = () => Promise.resolve(new Response('ok'));
		await onRequest(context('/'), ok);
		await onRequest(context('/'), ok);
		expect(start).toHaveBeenCalledTimes(1);
		expect(Sentinel.isEnabled()).toBe(false);
	});

	it('on Workers, sends what a component captures while the page streams, once the body ends', async () => {
		const { fetch, requests } = fakeFetch();
		Sentinel.start({ dsn: DSN, fetch });
		const waits: Promise<unknown>[] = [];
		const locals: Locals = { cfContext: { waitUntil: (p) => waits.push(p) } };
		const chunks = ['<html><head></head>', '<body>late</body></html>'];
		const streamed = new ReadableStream<Uint8Array>({
			pull(controller) {
				const chunk = chunks.shift();
				if (chunk === undefined) return controller.close();
				// The second chunk is a component rendered after Astro answered.
				if (chunk.includes('late')) Sentinel.capture(new Error('captured while streaming'));
				controller.enqueue(new TextEncoder().encode(chunk));
			},
		});
		const original = new Response(streamed, {
			status: 203,
			headers: { 'content-type': 'text/html', 'x-page': 'orders' },
		});
		const flush = vi.spyOn(Sentinel, 'flush');
		const response = await sentinelMiddleware()(context('/', locals), () =>
			Promise.resolve(original),
		);
		expect(waits).toHaveLength(1);
		// Registered with waitUntil now, but the flush itself waits for the body.
		expect(flush).not.toHaveBeenCalled();
		expect(response.status).toBe(203);
		expect(response.headers.get('x-page')).toBe('orders');
		expect(await response.text()).toBe('<html><head></head><body>late</body></html>');
		await Promise.all(waits);
		expect(flush).toHaveBeenCalledTimes(1);
		expect(eventOf(requests[0]?.body ?? '').exception).toMatchObject({
			values: [{ value: 'captured while streaming' }],
		});
	});

	it('on Workers, flushes when the visitor cancels the body', async () => {
		const { fetch } = fakeFetch();
		Sentinel.start({ dsn: DSN, fetch });
		const flush = vi.spyOn(Sentinel, 'flush');
		const waits: Promise<unknown>[] = [];
		const locals: Locals = { cfContext: { waitUntil: (p) => waits.push(p) } };
		const endless = new ReadableStream<Uint8Array>({
			pull(controller) {
				controller.enqueue(new Uint8Array([1]));
			},
		});
		const response = await sentinelMiddleware()(context('/', locals), () =>
			Promise.resolve(new Response(endless)),
		);
		await response.body?.cancel('closed tab');
		await Promise.all(waits);
		expect(flush).toHaveBeenCalledTimes(1);
	});

	it('on Workers, flushes after a while when nobody reads the body', async () => {
		vi.useFakeTimers();
		try {
			Sentinel.start({ dsn: DSN, fetch: fakeFetch().fetch });
			const flush = vi.spyOn(Sentinel, 'flush');
			const waits: Promise<unknown>[] = [];
			const locals: Locals = { cfContext: { waitUntil: (p) => waits.push(p) } };
			await sentinelMiddleware()(context('/', locals), () =>
				Promise.resolve(new Response('never read', { headers: { 'content-type': 'text/html' } })),
			);
			await vi.advanceTimersByTimeAsync(BODY_WAIT_MS - 1);
			expect(flush).not.toHaveBeenCalled();
			await vi.advanceTimersByTimeAsync(1);
			expect(flush).toHaveBeenCalledTimes(1);
		} finally {
			vi.useRealTimers();
		}
	});

	it('on Workers, returns a bodiless or 101 response as it is, settled right away', async () => {
		Sentinel.start({ dsn: DSN, fetch: fakeFetch().fetch });
		const waits: Promise<unknown>[] = [];
		const locals: Locals = { cfContext: { waitUntil: (p) => waits.push(p) } };
		const empty = new Response(null, { status: 204 });
		expect(await sentinelMiddleware()(context('/', locals), () => Promise.resolve(empty))).toBe(
			empty,
		);
		expect(waits).toHaveLength(1);
	});

	it('captures a component that throws while the page streams, and keeps the stream error', async () => {
		const { fetch, requests } = fakeFetch();
		NodeSentinel.start({ dsn: DSN, fetch, captureUnhandled: false });
		let sent = false;
		const failing = new ReadableStream<Uint8Array>({
			pull(controller) {
				if (!sent) {
					sent = true;
					controller.enqueue(new TextEncoder().encode('<html><head></head><body>'));
					return;
				}
				controller.error(new TypeError('Cannot read properties of undefined (reading "name")'));
			},
		});
		const page = new Response(failing, { headers: { 'content-type': 'text/html; charset=utf-8' } });
		const response = await sentinelMiddleware()(context('/orders/7'), () => Promise.resolve(page));
		await expect(response.text()).rejects.toThrow('reading "name"');
		await NodeSentinel.flush(1000);
		expect(requests).toHaveLength(1);
		expect(eventOf(requests[0]?.body ?? '')).toMatchObject({
			tags: { method: 'GET', route: '/orders/[id]' },
			exception: { values: [{ type: 'TypeError', mechanism: { type: 'astro', handled: false } }] },
		});
	});

	it('leaves non-page bodies alone off Workers (no extra stream)', async () => {
		NodeSentinel.start({ dsn: DSN, fetch: fakeFetch().fetch, captureUnhandled: false });
		const json = new Response('{"ok":true}', { headers: { 'content-type': 'application/json' } });
		expect(await sentinelMiddleware()(context('/api'), () => Promise.resolve(json))).toBe(json);
	});

	it('skips prerendered pages (rendered at build time): no start, no capture', async () => {
		const start = vi.fn(() => ({ dsn: DSN, fetch: fakeFetch().fetch }));
		const onRequest = sentinelMiddleware({ sentinel: Sentinel, start });
		const error = new Error('broken at build time');
		const prerendered = { ...context('/about'), isPrerendered: true };
		await expect(onRequest(prerendered, () => Promise.reject(error))).rejects.toBe(error);
		expect(start).not.toHaveBeenCalled();
		expect(Sentinel.isEnabled()).toBe(false);
	});

	it("gives start the request's context (bindings in locals before @astrojs/cloudflare 13)", async () => {
		const locals = { runtime: { env: { SENTINEL_DSN: DSN } } };
		const start = vi.fn((ctx: { locals?: unknown }) => ({
			dsn: (ctx.locals as typeof locals).runtime.env.SENTINEL_DSN,
			fetch: fakeFetch().fetch,
		}));
		await sentinelMiddleware({ sentinel: Sentinel, start })(context('/', locals), () =>
			Promise.resolve(new Response(null, { status: 204 })),
		);
		expect(Sentinel.isEnabled()).toBe(true);
	});

	it('uses the SDK the app started when given none (Node adapter)', async () => {
		const { fetch, requests } = fakeFetch();
		NodeSentinel.start({ dsn: DSN, fetch, captureUnhandled: false });
		const onRequest = sentinelMiddleware();
		await expect(
			onRequest(context('/'), () => Promise.reject(new TypeError('x is undefined'))),
		).rejects.toThrow('x is undefined');
		await NodeSentinel.flush(1000);
		expect(eventOf(requests[0]?.body ?? '').platform).toBe('node');
	});

	it('does nothing when no SDK runs', async () => {
		const onRequest = sentinelMiddleware();
		const error = new Error('boom');
		await expect(onRequest(context('/'), () => Promise.reject(error))).rejects.toBe(error);
	});

	it('survives the removed `locals.runtime` of @astrojs/cloudflare 13+, and reads the old one', async () => {
		const { fetch, requests } = fakeFetch();
		Sentinel.start({ dsn: DSN, fetch });
		const onRequest = sentinelMiddleware();
		const throwing = Object.defineProperty({}, 'runtime', {
			get() {
				throw new Error('Astro.locals.runtime has been removed');
			},
		});
		await expect(
			onRequest(context('/', throwing), () => Promise.reject(new Error('a'))),
		).rejects.toThrow('a');
		const waits: Promise<unknown>[] = [];
		const old = { runtime: { ctx: { waitUntil: (p: Promise<unknown>) => waits.push(p) } } };
		await expect(
			onRequest(context('/', old), () => Promise.reject(new Error('b'))),
		).rejects.toThrow('b');
		expect(waits).toHaveLength(1);
		await Promise.all(waits);
		expect(requests.length).toBeGreaterThanOrEqual(1);
	});

	it('captures an error once across two middleware layers', async () => {
		const { fetch, requests } = fakeFetch();
		Sentinel.start({ dsn: DSN, fetch });
		const outer = sentinelMiddleware();
		const inner = sentinelMiddleware();
		const error = new Error('once');
		await expect(
			outer(context('/'), () => inner(context('/'), () => Promise.reject(error))),
		).rejects.toBe(error);
		await Sentinel.flush(1000);
		expect(requests).toHaveLength(1);
	});
});
