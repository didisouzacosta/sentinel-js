import { expect, type Page, test } from '@playwright/test';
import { parseEnvelope, type Received, type Servers, startServers } from './support/server.ts';

let servers: Servers;

test.beforeAll(async () => {
	servers = await startServers();
});
test.afterAll(async () => {
	await servers.close();
});
test.beforeEach(() => {
	servers.reset();
});

type Event = Record<string, unknown> & {
	exception?: { values: Array<Record<string, unknown>> };
	breadcrumbs?: Array<Record<string, unknown>>;
};

const envelopes = () => servers.received.filter((r) => r.method === 'POST');
const events = () => envelopes().map((r) => parseEnvelope(r.body).event as Event);

async function open(page: Page, options: Record<string, unknown> = {}): Promise<void> {
	await page.goto(`${servers.pageOrigin}/?token=abc123#private`);
	await page.waitForFunction(() => (window as unknown as { appReady?: boolean }).appReady);
	await page.evaluate(
		(opts) => {
			(
				window as unknown as { app: { Sentinel: { start(o: unknown): boolean } } }
			).app.Sentinel.start(opts);
		},
		{ dsn: servers.dsn, release: 'web@1.2.3', environment: 'test', ...options },
	);
}

async function run(page: Page, script: string, arg?: unknown): Promise<unknown> {
	return page.evaluate(
		([name, value]) => {
			const app = (window as unknown as { app: Record<string, (v: unknown) => unknown> }).app;
			return app[name as string]?.(value);
		},
		[script, arg] as const,
	);
}

async function waitForEnvelopes(count: number): Promise<Received[]> {
	await expect.poll(() => envelopes().length, { timeout: 5_000 }).toBeGreaterThanOrEqual(count);
	return envelopes();
}

const appScript = () => `${servers.pageOrigin}/pages/app.js`;

test('an unhandled error reaches Sentinel with the page as the request', async ({ page }) => {
	await page
		.context()
		.addCookies([{ name: 'session', value: 'secret-cookie', url: servers.pageOrigin }]);
	await open(page);
	await run(page, 'throwLater', 'boom from the page');
	const [request] = await waitForEnvelopes(1);
	if (!request) throw new Error('no envelope');

	// A simple CORS request: no preflight, text/plain, no cookies, no auth header.
	expect(servers.received.filter((r) => r.method === 'OPTIONS')).toHaveLength(0);
	expect(request.path).toBe('/api/7/envelope/');
	expect(request.headers['content-type']).toBe('text/plain;charset=UTF-8');
	expect(request.headers['sec-fetch-mode']).toBe('cors');
	expect(request.headers.cookie).toBeUndefined();
	expect(request.headers['x-sentry-auth']).toBeUndefined();

	const { header, event } = parseEnvelope(request.body);
	expect(header.dsn).toBe(servers.dsn);
	expect(event).toMatchObject({
		platform: 'javascript',
		level: 'error',
		release: 'web@1.2.3',
		environment: 'test',
		request: {
			url: `${servers.pageOrigin}/?token=%5BFiltered%5D`,
			headers: { 'user-agent': expect.stringContaining('Chrome') },
		},
	});
	const [exception] = (event as Event).exception?.values ?? [];
	expect(exception).toMatchObject({
		type: 'Error',
		value: 'boom from the page',
		mechanism: { type: 'onerror', handled: false },
	});
	const frames =
		(exception?.stacktrace as { frames: Array<Record<string, unknown>> } | undefined)?.frames ?? [];
	const top = frames.at(-1);
	expect(top).toMatchObject({ function: 'throwFromApp', filename: appScript(), in_app: true });
	expect(typeof top?.lineno).toBe('number');
	expect(typeof top?.colno).toBe('number');
});

test('an unhandled rejection is captured', async ({ page }) => {
	await open(page);
	await run(page, 'rejectLater', 'rejected on purpose');
	await waitForEnvelopes(1);
	const [exception] = events()[0]?.exception?.values ?? [];
	expect(exception).toMatchObject({
		type: 'TypeError',
		value: 'rejected on purpose',
		mechanism: { type: 'onunhandledrejection', handled: false },
	});
});

test('a captured error keeps its tags and is handled', async ({ page }) => {
	await open(page);
	const id = await run(page, 'captureHandled', 'handled in checkout');
	expect(id).toMatch(/^[0-9a-f]{32}$/);
	await waitForEnvelopes(1);
	const event = events()[0];
	expect(event).toMatchObject({ event_id: id, tags: { flow: 'checkout' } });
	expect(event?.exception?.values[0]).toMatchObject({ value: 'handled in checkout' });
	expect(event?.exception?.values[0]?.mechanism).toMatchObject({ handled: true });
});

test('breadcrumbs: failed fetch and navigation only, never the console', async ({ page }) => {
	await open(page);
	await page.evaluate(() => console.log('typed secret in the console'));
	expect(await run(page, 'fetchStatus', '/ok')).toBe(200);
	expect(await run(page, 'fetchStatus', '/broken?api_key=k1')).toBe(500);
	expect(await run(page, 'fetchStatus', '/missing')).toBe(404);
	await page.evaluate(() => history.pushState({}, '', '/next?session=s1'));
	await run(page, 'captureHandled', 'after breadcrumbs');
	await waitForEnvelopes(1);
	const breadcrumbs = (events()[0]?.breadcrumbs ?? []).map(({ timestamp, ...rest }) => rest);
	expect(breadcrumbs).toEqual([
		{
			category: 'fetch',
			level: 'error',
			data: {
				method: 'GET',
				url: `${servers.pageOrigin}/broken?api_key=%5BFiltered%5D`,
				status_code: 500,
			},
		},
		{
			category: 'fetch',
			level: 'warning',
			data: { method: 'GET', url: `${servers.pageOrigin}/missing`, status_code: 404 },
		},
		{
			category: 'navigation',
			data: {
				from: `${servers.pageOrigin}/?token=%5BFiltered%5D`,
				to: `${servers.pageOrigin}/next?session=%5BFiltered%5D`,
			},
		},
	]);
	expect(JSON.stringify(events())).not.toContain('typed secret');
});

test('closing the page sends waiting events as keepalive fetches without cookies', async ({
	page,
}) => {
	await page
		.context()
		.addCookies([{ name: 'session', value: 'secret-cookie', url: servers.pageOrigin }]);
	servers.failNext(1);
	await open(page);
	await run(page, 'throwLater', 'first, hits a 503');
	await waitForEnvelopes(1);
	await run(page, 'captureHandled', 'second, waits for the backoff');
	// The queue now waits 30 s; leaving the page must not lose either event.
	await page.goto('about:blank');
	const received = await waitForEnvelopes(3);
	const exits = received.slice(1);
	expect(exits.map((r) => r.headers['sec-fetch-mode'])).toEqual(['cors', 'cors']);
	expect(exits.map((r) => r.headers.cookie)).toEqual([undefined, undefined]);
	expect(exits.map((r) => r.headers['content-type'])).toEqual([
		'text/plain;charset=UTF-8',
		'text/plain;charset=UTF-8',
	]);
	expect(exits.map((r) => parseEnvelope(r.body).header.dsn)).toEqual([servers.dsn, servers.dsn]);
	expect(events().map((e) => e.exception?.values[0]?.value)).toEqual([
		'first, hits a 503',
		'first, hits a 503',
		'second, waits for the backoff',
	]);
});

test('a tab switch during an outage keeps events for the retry', async ({ page }) => {
	servers.failNext(1);
	await open(page);
	await run(page, 'throwLater', 'waits for the retry');
	await waitForEnvelopes(1);
	await page.evaluate(() => {
		Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
		document.dispatchEvent(new Event('visibilitychange'));
	});
	await page.waitForTimeout(300);
	expect(envelopes()).toHaveLength(1);
	await page.goto('about:blank');
	await waitForEnvelopes(2);
	expect(events().map((e) => e.exception?.values[0]?.value)).toEqual([
		'waits for the retry',
		'waits for the retry',
	]);
});

test("consent: 'required' sends nothing until grantConsent", async ({ page }) => {
	await open(page, { consent: 'required' });
	await run(page, 'throwLater', 'before consent');
	await page.waitForTimeout(500);
	await page.goto(`${servers.pageOrigin}/`).catch(() => {});
	expect(servers.received).toHaveLength(0);

	await open(page, { consent: 'required' });
	await run(page, 'throwLater', 'held until consent');
	await page.waitForTimeout(300);
	expect(servers.received).toHaveLength(0);
	await page.evaluate(() =>
		(
			window as unknown as { app: { Sentinel: { grantConsent(): void } } }
		).app.Sentinel.grantConsent(),
	);
	await waitForEnvelopes(1);
	expect(events().map((e) => e.exception?.values[0]?.value)).toEqual(['held until consent']);
});

test('a cross-origin "Script error." without details is skipped', async ({ page }) => {
	await open(page);
	await page.evaluate((src) => {
		const script = document.createElement('script');
		script.src = src;
		document.head.append(script);
	}, `${servers.ingestOrigin}/opaque.js`);
	await page.waitForTimeout(500);
	await run(page, 'captureHandled', 'marker');
	await waitForEnvelopes(1);
	expect(events().map((e) => e.exception?.values[0]?.value)).toEqual(['marker']);
});
