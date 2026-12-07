import { afterEach, describe, expect, it, vi } from 'vitest';
import { createSentinel, type SentinelApi } from '../../src/core/sentinel.ts';
import {
	type BrowserLike,
	type BrowserOptions,
	browserInApp,
	createBrowserAdapter,
	scriptUrl,
} from '../../src/runtime/browser.ts';
import { eventOf, FakeClock, fakeFetch, settle } from '../support/fakes.ts';

const DSN = 'https://pubkey@sentinel.example.com/4';
const PAGE = 'https://app.example.com/orders?id=7&token=abc#tab';

interface FakePage extends BrowserLike {
	beacons: Array<{ url: string; body: string }>;
	/** Every call to the page's fetch, including the SDK's sends as the page hides or closes. */
	fetchCalls: Array<{ url: string; init: RequestInit | undefined }>;
	pageFetchAnswers: Array<Response | Error>;
	location: { href: string; origin: string };
	document: EventTarget & { visibilityState: string };
	history: { pushState: (...args: unknown[]) => void; replaceState: (...args: unknown[]) => void };
}

function fakePage(): FakePage {
	const target = new EventTarget();
	const doc = Object.assign(new EventTarget(), { visibilityState: 'visible' });
	const page: FakePage = {
		addEventListener: target.addEventListener.bind(target),
		removeEventListener: target.removeEventListener.bind(target),
		dispatchEvent: target.dispatchEvent.bind(target),
		location: { href: PAGE, origin: 'https://app.example.com' },
		navigator: {
			userAgent: 'Mozilla/5.0 Test',
			sendBeacon: (url: string, body: string) => {
				page.beacons.push({ url, body });
				return true;
			},
		},
		document: doc,
		history: {
			pushState: (_state: unknown, _title: unknown, url?: unknown) => {
				page.location.href = new URL(String(url), page.location.href).href;
			},
			replaceState: (_state: unknown, _title: unknown, url?: unknown) => {
				page.location.href = new URL(String(url), page.location.href).href;
			},
		},
		fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
			page.fetchCalls.push({ url: String(input instanceof Request ? input.url : input), init });
			const next = page.pageFetchAnswers.shift();
			if (next instanceof Error) throw next;
			return next ?? new Response('ok');
		},
		beacons: [],
		fetchCalls: [],
		pageFetchAnswers: [],
	} as FakePage;
	return page;
}

const dispatch = (page: FakePage, event: Event) =>
	(page as unknown as EventTarget).dispatchEvent(event);

function errorEvent(fields: Partial<ErrorEvent>): Event {
	return Object.assign(new Event('error'), fields);
}

function setup(answers: Parameters<typeof fakeFetch>[0] = []) {
	const page = fakePage();
	const clock = new FakeClock();
	const { fetch, requests } = fakeFetch(answers);
	let id = 0;
	const sentinel: SentinelApi<BrowserOptions> = createSentinel(
		createBrowserAdapter(() => page),
		{ clock, fetch, newEventId: () => (++id).toString(16).padStart(32, '0') },
	);
	return { page, clock, sentinel, requests };
}

let current: SentinelApi<BrowserOptions> | null = null;
afterEach(async () => {
	await current?.close(10);
	current = null;
	vi.restoreAllMocks();
});

describe('browser entry', () => {
	it('captures a window error with the page as the request, without leaking the page secrets', async () => {
		const { page, sentinel, requests } = setup();
		current = sentinel;
		sentinel.start({ dsn: DSN, release: 'web@1.0.0' });
		const error = new TypeError('x is undefined');
		error.stack =
			'TypeError: x is undefined\n    at render (https://app.example.com/assets/index-abc.js?v=2:10:5)\n    at https://cdn.example.net/react.js:1:1';
		dispatch(page, errorEvent({ error, message: error.message }));
		await settle();
		const event = eventOf(requests[0]?.body ?? '');
		expect(event).toMatchObject({
			platform: 'javascript',
			level: 'error',
			release: 'web@1.0.0',
			request: {
				url: 'https://app.example.com/orders?id=7&token=%5BFiltered%5D',
				headers: { 'user-agent': 'Mozilla/5.0 Test' },
			},
		});
		const value = (event.exception as { values: Array<Record<string, unknown>> }).values[0];
		expect(value?.mechanism).toEqual({ type: 'onerror', handled: false });
		expect((value?.stacktrace as { frames: unknown[] } | undefined)?.frames).toEqual([
			{ filename: 'https://cdn.example.net/react.js', lineno: 1, colno: 1, in_app: false },
			{
				function: 'render',
				filename: 'https://app.example.com/assets/index-abc.js',
				lineno: 10,
				colno: 5,
				in_app: true,
			},
		]);
		expect(JSON.stringify(event)).not.toMatch(/cookie/i);
	});

	it('sends a simple request: text/plain, the DSN in the envelope header, no cookies, keepalive', async () => {
		const { page, sentinel, requests } = setup();
		current = sentinel;
		sentinel.start({ dsn: 'https://pubkey:legacy-secret@sentinel.example.com/4' });
		dispatch(page, errorEvent({ error: new Error('boom'), message: 'boom' }));
		await settle();
		const request = requests[0];
		expect(request?.url).toBe('https://sentinel.example.com/api/4/envelope/');
		expect(request?.init.headers).toEqual({ 'Content-Type': 'text/plain;charset=UTF-8' });
		expect(request?.init.credentials).toBe('omit');
		expect(request?.init.keepalive).toBe(true);
		const header = JSON.parse(request?.body.split('\n')[0] ?? '{}');
		expect(header.dsn).toBe('https://pubkey@sentinel.example.com/4');
		expect(request?.body).not.toContain('legacy-secret');
	});

	it('turns an error event without an error object into one with its location', async () => {
		const { page, sentinel, requests } = setup();
		current = sentinel;
		sentinel.start({ dsn: DSN });
		dispatch(
			page,
			errorEvent({
				error: null,
				message: 'Uncaught ReferenceError: y is not defined',
				filename: 'https://app.example.com/app.js',
				lineno: 3,
				colno: 9,
			}),
		);
		await settle();
		const value = (
			eventOf(requests[0]?.body ?? '').exception as {
				values: Array<{ value: string; stacktrace: { frames: unknown[] } }>;
			}
		).values[0];
		expect(value?.value).toBe('Uncaught ReferenceError: y is not defined');
		expect(value?.stacktrace.frames).toEqual([
			{ filename: 'https://app.example.com/app.js', lineno: 3, colno: 9, in_app: true },
		]);
	});

	it('skips the opaque "Script error." of cross-origin scripts', async () => {
		const { page, sentinel, requests } = setup();
		current = sentinel;
		sentinel.start({ dsn: DSN });
		dispatch(page, errorEvent({ error: null, message: 'Script error.' }));
		await settle();
		expect(requests).toHaveLength(0);
	});

	it('captures unhandled rejections, including non-Error reasons', async () => {
		const { page, sentinel, requests } = setup();
		current = sentinel;
		sentinel.start({ dsn: DSN });
		dispatch(page, Object.assign(new Event('unhandledrejection'), { reason: 'plain string' }));
		await settle();
		const value = (
			eventOf(requests[0]?.body ?? '').exception as {
				values: Array<{ value: string; mechanism: unknown }>;
			}
		).values[0];
		expect(value).toMatchObject({
			value: 'plain string',
			mechanism: { type: 'onunhandledrejection', handled: false },
		});
	});

	it('on pagehide, sends what waits in a backoff as keepalive fetches without cookies', async () => {
		const { page, sentinel, requests } = setup([new Response('', { status: 503 })]);
		current = sentinel;
		sentinel.start({ dsn: DSN });
		sentinel.capture(new Error('first')); // 503: waits in a backoff
		await settle();
		sentinel.capture(new Error('second'));
		dispatch(page, new Event('pagehide'));
		expect(requests).toHaveLength(1);
		expect(page.beacons).toHaveLength(0);
		expect(page.fetchCalls.map((c) => c.url)).toEqual([
			'https://sentinel.example.com/api/4/envelope/',
			'https://sentinel.example.com/api/4/envelope/',
		]);
		const init = page.fetchCalls[0]?.init;
		expect(init).toMatchObject({
			method: 'POST',
			headers: { 'Content-Type': 'text/plain;charset=UTF-8' },
			credentials: 'omit',
			keepalive: true,
		});
		const bodies = page.fetchCalls.map((c) => String(c.init?.body));
		const values = bodies.map(
			(b) => (eventOf(b).exception as { values: Array<{ value: string }> }).values[0]?.value,
		);
		expect(values).toEqual(['first', 'second']);
		expect(JSON.parse(bodies[0]?.split('\n')[0] ?? '{}').dsn).toBe(DSN);
		// Nothing goes twice, and the exit sends add no fetch breadcrumbs.
		dispatch(page, new Event('pagehide'));
		expect(page.fetchCalls).toHaveLength(2);
	});

	it('when the page turns hidden, waits out a network backoff; closing then sends once', async () => {
		const { page, sentinel } = setup([new Response('', { status: 503 })]);
		current = sentinel;
		sentinel.start({ dsn: DSN });
		sentinel.capture(new Error('first'));
		await settle();
		page.document.visibilityState = 'hidden';
		page.document.dispatchEvent(new Event('visibilitychange'));
		expect(page.fetchCalls).toHaveLength(0);
		dispatch(page, new Event('pagehide'));
		dispatch(page, new Event('pagehide'));
		expect(page.fetchCalls).toHaveLength(1);
	});

	it('uses sendBeacon where fetch has no keepalive', async () => {
		const { page, sentinel } = setup([new Response('', { status: 503 })]);
		current = sentinel;
		delete page.fetch;
		sentinel.start({ dsn: DSN });
		sentinel.capture(new Error('first'));
		await settle();
		dispatch(page, new Event('pagehide'));
		expect(page.beacons.map((b) => b.url)).toEqual([
			'https://sentinel.example.com/api/4/envelope/',
		]);
	});

	it('keeps events waiting for consent on the page when it closes', async () => {
		const { page, sentinel, requests } = setup();
		current = sentinel;
		sentinel.start({ dsn: DSN, consent: 'required' });
		sentinel.capture(new Error('private until consent'));
		dispatch(page, new Event('pagehide'));
		await settle();
		expect(page.fetchCalls).toHaveLength(0);
		expect(page.beacons).toHaveLength(0);
		expect(requests).toHaveLength(0);
	});

	it('records failed fetch calls as breadcrumbs, masked, and skips its own requests', async () => {
		const { page, sentinel, requests } = setup();
		current = sentinel;
		sentinel.start({ dsn: DSN });
		page.pageFetchAnswers.push(
			new Response('', { status: 200 }),
			new Response('', { status: 404 }),
			new Response('', { status: 502 }),
			new Error('offline'),
			new DOMException('The user aborted a request.', 'AbortError'),
			new Response('', { status: 409 }),
			new Response('', { status: 422 }),
			new Response('', { status: 500 }),
		);
		const pageFetch = page.fetch as NonNullable<BrowserLike['fetch']>;
		await pageFetch('/api/ok');
		await pageFetch('/api/missing?api_key=s3cret');
		await pageFetch(new URL('https://api.example.com/orders'), { method: 'post' });
		await pageFetch('/api/down').catch(() => {});
		await pageFetch('/api/cancelled').catch(() => {});
		await pageFetch(new Request('https://app.example.com/api/items', { method: 'DELETE' }));
		await pageFetch(new Request('https://app.example.com/api/items'), { method: 'patch' });
		await pageFetch('https://sentinel.example.com/api/4/envelope/');
		await settle();
		sentinel.capture(new Error('after'));
		await settle();
		const crumbs = eventOf(requests[0]?.body ?? '').breadcrumbs as Array<Record<string, unknown>>;
		expect(crumbs.map((c) => [c.category, c.level, c.data])).toEqual([
			[
				'fetch',
				'warning',
				{
					method: 'GET',
					url: 'https://app.example.com/api/missing?api_key=%5BFiltered%5D',
					status_code: 404,
				},
			],
			[
				'fetch',
				'error',
				{ method: 'POST', url: 'https://api.example.com/orders', status_code: 502 },
			],
			['fetch', 'error', { method: 'GET', url: 'https://app.example.com/api/down' }],
			[
				'fetch',
				'warning',
				{ method: 'DELETE', url: 'https://app.example.com/api/items', status_code: 409 },
			],
			[
				'fetch',
				'warning',
				{ method: 'PATCH', url: 'https://app.example.com/api/items', status_code: 422 },
			],
		]);
	});

	it('records history navigation and restores the page globals on close', async () => {
		const { page, sentinel, requests } = setup();
		const originalPush = page.history.pushState;
		const originalFetch = page.fetch;
		sentinel.start({ dsn: DSN });
		expect(page.history.pushState).not.toBe(originalPush);
		page.history.pushState({}, '', '/checkout?session=xyz');
		page.history.replaceState({}, '', '/checkout?session=xyz'); // same URL: no breadcrumb
		sentinel.capture(new Error('nav'));
		await settle();
		const crumbs = eventOf(requests[0]?.body ?? '').breadcrumbs as Array<Record<string, unknown>>;
		expect(crumbs).toHaveLength(1);
		expect(crumbs[0]).toMatchObject({
			category: 'navigation',
			data: {
				from: 'https://app.example.com/orders?id=7&token=%5BFiltered%5D',
				to: 'https://app.example.com/checkout?session=%5BFiltered%5D',
			},
		});
		await sentinel.close(10);
		expect(page.history.pushState).toBe(originalPush);
		expect(page.fetch).toBe(originalFetch);
		dispatch(page, errorEvent({ error: new Error('after close'), message: 'x' }));
		await settle();
		expect(requests).toHaveLength(1);
	});

	it('a wrapper another script wrapped again goes quiet after close', async () => {
		const { page, sentinel, requests } = setup();
		current = sentinel;
		sentinel.start({ dsn: DSN });
		const ours = page.history.pushState;
		page.history.pushState = (...args: unknown[]) => ours(...args); // a router wraps it after us
		await sentinel.close(10);
		sentinel.start({ dsn: DSN });
		page.history.pushState({}, '', '/next');
		sentinel.capture(new Error('after restart'));
		await settle();
		const crumbs = eventOf(requests[0]?.body ?? '').breadcrumbs as Array<Record<string, unknown>>;
		expect(crumbs.filter((c) => c.category === 'navigation')).toHaveLength(1);
	});

	it('turns the automatic breadcrumbs off on request', () => {
		const { page, sentinel } = setup();
		current = sentinel;
		const originalPush = page.history.pushState;
		const originalFetch = page.fetch;
		sentinel.start({ dsn: DSN, breadcrumbs: { navigation: false, fetch: false } });
		expect(page.history.pushState).toBe(originalPush);
		expect(page.fetch).toBe(originalFetch);
	});

	it("waits for grantConsent with consent: 'required' (default notRequired)", async () => {
		const { page, sentinel, requests } = setup();
		current = sentinel;
		sentinel.start({ dsn: DSN, consent: 'required' });
		dispatch(page, errorEvent({ error: new Error('held'), message: 'held' }));
		dispatch(page, new Event('pagehide'));
		await settle();
		expect(requests).toHaveLength(0);
		expect(page.beacons).toHaveLength(0);
		sentinel.grantConsent();
		await settle();
		expect(requests).toHaveLength(1);
	});

	it('starts without a window (server-side rendering) and does nothing there', () => {
		const sentinel = createSentinel(
			createBrowserAdapter(() => ({}) as BrowserLike),
			{
				fetch: fakeFetch().fetch,
			},
		);
		current = sentinel;
		expect(sentinel.start({ dsn: DSN })).toBe(true);
		expect(sentinel.capture(new Error('ssr'))).not.toBe('');
	});
});

describe('browser helpers', () => {
	it('in app: the page origin only, never node_modules', () => {
		const origin = 'https://app.example.com';
		expect(browserInApp('https://app.example.com/assets/a.js', origin)).toBe(true);
		expect(browserInApp('https://app.example.com/node_modules/.vite/deps/react.js', origin)).toBe(
			false,
		);
		expect(browserInApp('https://cdn.example.net/a.js', origin)).toBe(false);
		expect(browserInApp('chrome-extension://abc/content.js', origin)).toBe(false);
		expect(browserInApp('[native code]', origin)).toBe(false);
		expect(browserInApp(undefined, origin)).toBe(false);
	});

	it('script URLs drop query and fragment; other paths stay', () => {
		expect(scriptUrl('https://app.example.com/a.js?v=1#x')).toBe('https://app.example.com/a.js');
		expect(scriptUrl('[native code]')).toBe('[native code]');
		expect(scriptUrl('webpack-internal:///./src/a.js')).toBe('webpack-internal:///./src/a.js');
	});
});
