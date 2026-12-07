import { existsSync, mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { expect, type Page, test } from '@playwright/test';
import { build, type Plugin } from 'esbuild';
import { parseEnvelope, type Servers, startServers } from './support/server.ts';

/**
 * C3: the /react entry in React DOM, in a real Chromium. The same app
 * (test/browser/react/app.ts) is bundled with React 19 (the root's) and with
 * React 18 (test/browser/react18, `npm ci --prefix test/browser/react18`),
 * as production builds, plus development builds for what differs there.
 */

const HERE = import.meta.dirname;
const OUT = join(HERE, '.build');
const REACT18 = join(HERE, 'react18');
const react18Installed = existsSync(join(REACT18, 'node_modules', 'react-dom'));

/** Every `react` and `react-dom` import, the SDK's included, resolved from the React 18 folder. */
function fromFolder(folder: string): Plugin {
	const require = createRequire(join(folder, 'package.json'));
	return {
		name: 'react-from-folder',
		setup(builder) {
			builder.onResolve({ filter: /^react(-dom)?(\/.*)?$/ }, (args) => ({
				path: require.resolve(args.path),
			}));
		},
	};
}

type Build = '19' | '18' | '19-dev' | '18-dev';

async function bundle(name: Build): Promise<void> {
	const dev = name.endsWith('-dev');
	await build({
		entryPoints: [join(HERE, 'react', 'app.ts')],
		outfile: join(OUT, `react${name}.js`),
		bundle: true,
		format: 'esm',
		platform: 'browser',
		target: 'es2022',
		define: { 'process.env.NODE_ENV': dev ? '"development"' : '"production"' },
		plugins: name.startsWith('18') ? [fromFolder(REACT18)] : [],
		logLevel: 'silent',
	});
}

let servers: Servers;

test.beforeAll(async () => {
	mkdirSync(OUT, { recursive: true });
	const builds: Build[] = react18Installed ? ['19', '19-dev', '18', '18-dev'] : ['19', '19-dev'];
	await Promise.all(builds.map(bundle));
	servers = await startServers();
});
test.afterAll(async () => {
	await servers?.close();
});
test.beforeEach(() => {
	servers.reset();
});

type Event = Record<string, unknown> & {
	exception?: { values: Array<Record<string, unknown>> };
	contexts?: { react?: { componentStack?: string; version?: string } };
};

const events = () =>
	servers.received
		.filter((r) => r.method === 'POST')
		.map((r) => parseEnvelope(r.body).event as Event);

async function onlyEvent(page: Page): Promise<Event> {
	await expect.poll(() => events().length, { timeout: 5_000 }).toBeGreaterThanOrEqual(1);
	// Give a duplicate (a second handler, the page's error event) the time to show up.
	await page.waitForTimeout(400);
	expect(events()).toHaveLength(1);
	return events()[0] as Event;
}

async function open(page: Page, version: Build): Promise<void> {
	// Uncaught errors also reach the console: they are expected here.
	page.on('pageerror', () => {});
	await page.goto(`${servers.pageOrigin}/react/index.html?react=${version}`);
	await page.waitForFunction(() => (window as unknown as { appReady?: boolean }).appReady);
	await page.evaluate((dsn) => {
		(window as unknown as { app: { start(dsn: string): void } }).app.start(dsn);
	}, servers.dsn);
	await page.waitForSelector('#crash-cart');
}

for (const version of ['19', '18'] as const) {
	test.describe(`React ${version}`, () => {
		test.skip(
			version === '18' && !react18Installed && !process.env.CI,
			'React 18 is not installed (npm ci --prefix test/browser/react18)',
		);

		test('a Sentinel boundary sends the error with the component stack and shows its fallback', async ({
			page,
		}) => {
			await open(page, version);
			await page.click('#crash-cart');
			await expect(page.locator('#fallback')).toBeVisible();
			const event = await onlyEvent(page);
			expect(event).toMatchObject({
				release: 'shop@3.0.0',
				tags: { area: 'cart' },
				contexts: { react: { version: expect.stringMatching(new RegExp(`^${version}\\.`)) } },
			});
			expect(event.contexts?.react?.componentStack).toMatch(/Cart[\s\S]*ErrorBoundary/);
			expect(event.exception?.values[0]).toMatchObject({
				type: 'RangeError',
				value: 'Quantity out of range',
				mechanism: { type: 'react.errorboundary', handled: true },
			});
			// The fallback shows the event id that was sent, and resetError brings the cart back.
			await expect(page.locator('#event-id')).toHaveText(String(event.event_id));
			await page.click('#retry');
			await expect(page.locator('#crash-cart')).toBeVisible();
		});

		test('an error nobody caught is sent once and React unmounts the page as usual', async ({
			page,
		}) => {
			await open(page, version);
			await page.click('#crash-root');
			await expect(page.locator('#app')).toBeEmpty();
			const event = await onlyEvent(page);
			const [exception] = event.exception?.values ?? [];
			expect(exception).toMatchObject({
				value: 'Nobody caught this',
				mechanism: { handled: false },
			});
			if (version === '19') {
				// React 19's root handler: the component stack comes along.
				expect(exception?.mechanism).toMatchObject({ type: 'react.uncaught' });
				expect(event.contexts?.react?.componentStack).toContain('Exploding');
			} else {
				// React 18 has no root handlers: the page's error handler of the browser SDK.
				expect(exception?.mechanism).toMatchObject({ type: 'onerror' });
			}
		});

		test('an error caught by an app boundary keeps its fallback', async ({ page }) => {
			await open(page, version);
			await page.click('#crash-widget');
			await expect(page.locator('#plain-fallback')).toBeVisible();
			if (version === '19') {
				const event = await onlyEvent(page);
				expect(event.exception?.values[0]).toMatchObject({
					type: 'TypeError',
					mechanism: { type: 'react.caught', handled: true },
				});
				expect(event.contexts?.react?.componentStack).toContain('Widget');
			} else {
				// React 18 tells nobody about it: only a Sentinel boundary sends it.
				await page.waitForTimeout(500);
				expect(events()).toHaveLength(0);
			}
		});
	});
}

test('React 19: a hydration mismatch React recovered from is sent as a warning', async ({
	page,
}) => {
	await open(page, '19');
	await page.evaluate(() => {
		(window as unknown as { app: { hydrateMismatch(): void } }).app.hydrateMismatch();
	});
	await expect(page.locator('#hydrate')).toHaveText('client');
	const event = await onlyEvent(page);
	expect(event.level).toBe('warning');
	expect(event.exception?.values[0]).toMatchObject({
		mechanism: { type: 'react.recoverable', handled: true },
	});
});

/**
 * Development builds. React 19 dev sends what production sends. React 18 dev
 * renders a failing component again on purpose and reports each attempt (a new
 * error object each time) as a page error, so the page's error handler sends
 * extra `onerror` events there; the README says so.
 */
test.describe('development builds', () => {
	const kinds = (list: Event[]) =>
		list.map((event) => (event.exception?.values[0]?.mechanism as { type?: string })?.type).sort();

	test('React 19-dev: an error nobody caught is sent once', async ({ page }) => {
		await open(page, '19-dev');
		await page.click('#crash-root');
		await expect(page.locator('#app')).toBeEmpty();
		expect(kinds([await onlyEvent(page)])).toEqual(['react.uncaught']);
	});

	test('React 19-dev: a Sentinel boundary sends one event', async ({ page }) => {
		await open(page, '19-dev');
		await page.click('#crash-cart');
		await expect(page.locator('#fallback')).toBeVisible();
		expect(kinds([await onlyEvent(page)])).toEqual(['react.errorboundary']);
	});

	test('React 18-dev: the boundary event arrives next to the replayed page errors', async ({
		page,
	}) => {
		test.skip(!react18Installed && !process.env.CI, 'React 18 missing');
		await open(page, '18-dev');
		await page.click('#crash-cart');
		await expect(page.locator('#fallback')).toBeVisible();
		await expect
			.poll(() => kinds(events()).includes('react.errorboundary'), { timeout: 5_000 })
			.toBe(true);
		await page.waitForTimeout(400);
		const others = kinds(events()).filter((kind) => kind !== 'react.errorboundary');
		expect(kinds(events()).filter((kind) => kind === 'react.errorboundary')).toHaveLength(1);
		expect(others.length).toBeGreaterThan(0);
		expect(others.every((kind) => kind === 'onerror')).toBe(true);
	});
});
