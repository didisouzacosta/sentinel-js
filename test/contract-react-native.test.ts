import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { createSentinel } from '../src/core/sentinel.ts';
import { createReactNativeAdapter, type ReactNativeEnv } from '../src/runtime/react-native.ts';
import { eventOf, FakeClock, fakeFetch, settle } from './support/fakes.ts';

/**
 * The envelope the `/react-native` entry sends for a fatal error in an iOS
 * release build (Hermes bytecode), byte for byte. The sentinel-lab repository
 * keeps an identical copy
 * (`packages/workers-sentinel/test/fixtures/sentinel-js-react-native-fatal.envelope`)
 * and checks that the server ingests it and maps its frames with the
 * build's composed source map, uploaded under the bundle name. Change both
 * together.
 *
 * Re-record with `RECORD_FIXTURES=1 npm test -- contract`.
 */
const FIXTURE = new URL('./fixtures/react-native-fatal.envelope', import.meta.url);

async function reactNativeEnvelope() {
	const clock = new FakeClock(Date.parse('2026-12-07T12:00:00.000Z'));
	const { fetch, requests } = fakeFetch();
	let handler: (error: unknown, isFatal?: boolean) => void = () => {};
	const env: ReactNativeEnv = {
		errorUtils: {
			getGlobalHandler: () => handler,
			setGlobalHandler: (next) => {
				handler = next;
			},
		},
		hermes: {
			enablePromiseRejectionTracker: () => {},
			getRuntimeProperties: () => ({ 'OSS Release Version': '0.88.2' }),
		},
		appState: { addEventListener: () => ({ remove() {} }) },
		platform: {
			OS: 'ios',
			Version: '27.2',
			constants: {
				systemName: 'iOS',
				osVersion: '27.2',
				interfaceIdiom: 'phone',
				reactNativeVersion: { major: 0, minor: 88, patch: 2 },
			},
		},
		dev: false,
		setTimeout: (callback, ms) => clock.setTimeout(callback, ms),
		clearTimeout: (id) => clock.clearTimeout(id),
	};
	const sentinel = createSentinel(
		createReactNativeAdapter(() => env),
		{
			clock,
			fetch,
			newEventId: () => '3c9e2a7b1f8d4e6a9b0c5d2e7f1a8b4c',
		},
	);
	sentinel.start({
		dsn: 'https://contractkey@sentinel.example.com/1',
		release: 'shop@1.4.0+52',
		consent: 'notRequired',
	});
	const error = new TypeError("Cannot read property 'total' of undefined");
	error.stack = [
		"TypeError: Cannot read property 'total' of undefined",
		'    at applyCoupon (address at /private/var/containers/Bundle/Application/1F2E-AB/Shop.app/main.jsbundle:1:20481)',
		'    at map (native)',
		'    at onPress (address at /private/var/containers/Bundle/Application/1F2E-AB/Shop.app/main.jsbundle:1:20733)',
	].join('\n');
	handler(error, true);
	await settle();
	const request = requests[0];
	if (!request) throw new Error('nothing sent');
	sentinel.close(0);
	return request;
}

describe('contract with the Sentinel server (React Native)', () => {
	it('sends the recorded envelope byte for byte', async () => {
		const { body } = await reactNativeEnvelope();
		if (process.env.RECORD_FIXTURES === '1' || !existsSync(FIXTURE)) writeFileSync(FIXTURE, body);
		expect(body).toBe(readFileSync(FIXTURE, 'utf8'));
	});

	it('is a fatal, unhandled error with bundle-named frames and no device identifiers', async () => {
		const { body } = await reactNativeEnvelope();
		const event = eventOf(body);
		expect(event).toMatchObject({
			level: 'fatal',
			platform: 'javascript',
			release: 'shop@1.4.0+52',
			contexts: { os: { name: 'iOS', version: '27.2' }, device: { family: 'phone' } },
		});
		const exception = (
			event.exception as {
				values: Array<{
					mechanism: unknown;
					stacktrace: { frames: Array<Record<string, unknown>> };
				}>;
			}
		).values[0];
		expect(exception?.mechanism).toEqual({ type: 'onerror', handled: false });
		expect(exception?.stacktrace.frames.map((f) => [f.filename, f.lineno, f.colno])).toEqual([
			['main.jsbundle', 1, 20733],
			['native', undefined, undefined],
			['main.jsbundle', 1, 20481],
		]);
		expect(body).not.toContain('/private/var/containers');
	});
});
