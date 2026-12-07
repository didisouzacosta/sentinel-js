import { type ChildProcess, execFile, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { expect, test } from '@playwright/test';
import { parseEnvelope, type Servers, startServers } from './support/server.ts';

/**
 * C2: the Astro example (examples/astro) built and served by its Node
 * adapter. Browser errors come through the integration, server-route errors
 * through the middleware. Needs `npm run build` and
 * `npm ci --prefix examples/astro` first.
 */

const EXAMPLE = join(import.meta.dirname, '..', '..', 'examples', 'astro');
const RELEASE = 'sentinel-astro-example@0.2.1';
const installed = existsSync(join(EXAMPLE, 'node_modules', 'astro'));

test.skip(
	!installed && !process.env.CI,
	'examples/astro is not installed (npm ci --prefix examples/astro)',
);
test.describe.configure({ timeout: 30_000 });

let servers: Servers;
let site: ChildProcess | undefined;
let origin = '';

function freePort(): Promise<number> {
	return new Promise((resolve, reject) => {
		const probe = createServer();
		probe.once('error', reject);
		probe.listen(0, '127.0.0.1', () => {
			const address = probe.address();
			probe.close(() => resolve(typeof address === 'object' && address ? address.port : 0));
		});
	});
}

test.beforeAll(async () => {
	test.setTimeout(180_000);
	servers = await startServers();
	await promisify(execFile)('npx', ['astro', 'build'], {
		cwd: EXAMPLE,
		env: { ...process.env, PUBLIC_SENTINEL_DSN: servers.dsn },
	});
	const port = await freePort();
	origin = `http://127.0.0.1:${port}`;
	site = spawn('node', ['dist/server/entry.mjs'], {
		cwd: EXAMPLE,
		env: { ...process.env, HOST: '127.0.0.1', PORT: String(port), SENTINEL_DSN: servers.dsn },
		stdio: 'ignore',
	});
	await expect
		.poll(
			() =>
				fetch(origin).then(
					(r) => r.status,
					() => 0,
				),
			{ timeout: 15_000 },
		)
		.toBe(200);
});
test.afterAll(async () => {
	site?.kill();
	await servers?.close();
});
test.beforeEach(() => {
	servers.reset();
});

type Event = Record<string, unknown> & {
	exception?: { values: Array<Record<string, unknown>> };
};

const events = () =>
	servers.received
		.filter((r) => r.method === 'POST')
		.map((r) => parseEnvelope(r.body).event as Event);

async function nextEvent(): Promise<Event> {
	await expect.poll(() => events().length, { timeout: 5_000 }).toBeGreaterThanOrEqual(1);
	return events()[0] as Event;
}

test('a click handler error in a page reaches Sentinel through the integration', async ({
	page,
}) => {
	await page.goto(`${origin}/?token=abc123`);
	await page.click('#throw');
	const event = await nextEvent();
	expect(event).toMatchObject({
		platform: 'javascript',
		release: RELEASE,
		environment: 'example',
		request: { url: `${origin}/?token=%5BFiltered%5D` },
	});
	const [exception] = event.exception?.values ?? [];
	expect(exception).toMatchObject({ type: 'SyntaxError', mechanism: { handled: false } });
	// Astro inlines small page scripts: the frame is the page itself, of the site's origin.
	const stack = exception?.stacktrace as { frames: Array<Record<string, unknown>> } | undefined;
	const frames = stack?.frames ?? [];
	expect(frames.some((f) => String(f.filename).startsWith(origin) && f.in_app === true)).toBe(true);
});

test('a rejected promise in a page reaches Sentinel', async ({ page }) => {
	await page.goto(origin);
	await page.click('#reject');
	const event = await nextEvent();
	expect(event.exception?.values[0]).toMatchObject({
		type: 'TypeError',
		value: 'Payment provider timed out',
	});
});

test('a page script uses the instance the integration started', async ({ page }) => {
	await page.goto(origin);
	await page.click('#capture');
	const event = await nextEvent();
	expect(event).toMatchObject({ release: RELEASE, tags: { flow: 'checkout' } });
	expect(event.exception?.values[0]).toMatchObject({
		type: 'SyntaxError',
		mechanism: { handled: true },
	});
});

test('a component that throws while the page streams is captured from the body', async ({
	request,
}) => {
	// Astro answered before the component ran: the status is already 200 and the page is cut short.
	const response = await request.get(`${origin}/summary`).catch(() => null);
	expect(response === null || response.status() === 200).toBe(true);
	const event = await nextEvent();
	expect(event).toMatchObject({
		platform: 'node',
		tags: { method: 'GET', route: '/summary' },
	});
	expect(event.exception?.values[0]).toMatchObject({
		type: 'TypeError',
		mechanism: { type: 'astro', handled: false },
	});
});

test('a page that throws on the server is captured by the middleware', async ({ page }) => {
	const response = await page.goto(`${origin}/orders/42?token=abc123`);
	expect(response?.status()).toBe(500);
	const event = await nextEvent();
	expect(event).toMatchObject({
		platform: 'node',
		release: RELEASE,
		environment: 'example',
		tags: { method: 'GET', route: '/orders/[id]' },
		// Astro builds the URL from its own host setting (localhost), not the Host header.
		request: { method: 'GET', url: expect.stringMatching(/\/orders\/42\?token=%5BFiltered%5D$/) },
	});
	expect(event.exception?.values[0]).toMatchObject({
		type: 'TypeError',
		mechanism: { type: 'astro', handled: false },
	});
	// Astro renders 500.astro through the middleware again: still one event.
	await page.waitForTimeout(500);
	expect(events()).toHaveLength(1);
});

test('an endpoint that throws is captured too', async ({ request }) => {
	const response = await request.get(`${origin}/api/report.json`);
	expect(response.status()).toBe(500);
	const event = await nextEvent();
	expect(event.tags).toMatchObject({ route: '/api/report.json' });
	expect(event.exception?.values[0]).toMatchObject({
		type: 'RangeError',
		value: 'Report period out of range',
	});
});
