import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { createSentinel } from '../src/core/sentinel.ts';
import { type BrowserLike, createBrowserAdapter } from '../src/runtime/browser.ts';
import { eventOf, FakeClock, fakeFetch, settle } from './support/fakes.ts';

/**
 * The envelope the `/browser` entry sends for an error, byte for byte. The
 * sentinel-lab repository keeps an identical copy
 * (`packages/workers-sentinel/test/fixtures/sentinel-js-browser-error.envelope`)
 * and checks that the server accepts it as a `text/plain` body with only the
 * DSN in the envelope header (no `X-Sentry-Auth`, no `sentry_key`), and keeps
 * the script URLs that source maps are looked up by. Change both together.
 *
 * Re-record with `RECORD_FIXTURES=1 npm test -- contract`.
 */
const FIXTURE = new URL('./fixtures/browser-error.envelope', import.meta.url);

const page: BrowserLike = {
	addEventListener: () => {},
	removeEventListener: () => {},
	location: {
		href: 'https://shop.example.com/checkout?session=abc#pay',
		origin: 'https://shop.example.com',
	},
	navigator: { userAgent: 'Mozilla/5.0 (Macintosh) Chrome/159.0 Safari/537.36' },
};

async function browserEnvelope() {
	const clock = new FakeClock(Date.parse('2026-12-07T12:00:00.000Z'));
	const { fetch, requests } = fakeFetch();
	const sentinel = createSentinel(
		createBrowserAdapter(() => page),
		{ clock, fetch, newEventId: () => '7b1d0c9e8f6a4b3c2d1e0f9a8b7c6d5e' },
	);
	sentinel.start({ dsn: 'https://contractkey@sentinel.example.com/1', release: 'shop-web@2.3.0' });
	sentinel.setUser({ id: 'visitor_9' });

	const error = new TypeError("Cannot read properties of undefined (reading 'total')");
	error.stack = [
		"TypeError: Cannot read properties of undefined (reading 'total')",
		'    at renderSummary (https://shop.example.com/assets/index-4f2a.js?v=7:1:20345)',
		'    at HTMLButtonElement.<anonymous> (https://shop.example.com/assets/index-4f2a.js?v=7:1:9811)',
		'    at https://cdn.example.net/vendor.js:2:118',
	].join('\n');
	sentinel.capture(error);
	await settle();
	const request = requests[0];
	if (!request) throw new Error('nothing sent');
	return request;
}

describe('contract with the Sentinel server (browser)', () => {
	it('sends the recorded envelope byte for byte', async () => {
		const { body } = await browserEnvelope();
		if (process.env.RECORD_FIXTURES === '1' || !existsSync(FIXTURE)) writeFileSync(FIXTURE, body);
		expect(body).toBe(readFileSync(FIXTURE, 'utf8'));
	});

	it('is a simple request with the DSN in the envelope header', async () => {
		const { url, init, body } = await browserEnvelope();
		expect(url).toBe('https://sentinel.example.com/api/1/envelope/');
		expect(init.headers).toEqual({ 'Content-Type': 'text/plain;charset=UTF-8' });
		expect(init.credentials).toBe('omit');
		expect(JSON.parse(body.split('\n')[0] ?? '{}').dsn).toBe(
			'https://contractkey@sentinel.example.com/1',
		);
		const event = eventOf(body);
		expect(event).toMatchObject({
			platform: 'javascript',
			request: {
				url: 'https://shop.example.com/checkout?session=%5BFiltered%5D',
				headers: { 'user-agent': expect.stringContaining('Chrome') },
			},
		});
		const frames = (
			(event.exception as { values: Array<{ stacktrace: { frames: unknown[] } }> }).values[0]
				?.stacktrace.frames ?? []
		).map((f) => f as Record<string, unknown>);
		expect(frames.map((f) => [f.filename, f.in_app])).toEqual([
			['https://cdn.example.net/vendor.js', false],
			['https://shop.example.com/assets/index-4f2a.js', true],
			['https://shop.example.com/assets/index-4f2a.js', true],
		]);
	});
});
