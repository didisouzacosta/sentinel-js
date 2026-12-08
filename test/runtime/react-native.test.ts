import { afterEach, describe, expect, it } from 'vitest';
import { createSentinel, defaultEventId, type SentinelApi } from '../../src/core/sentinel.ts';
import { parseDsn } from '../../src/envelope/dsn.ts';
import {
	bundleFileName,
	createReactNativeAdapter,
	MAX_SAVED_BYTES,
	type ReactNativeEnv,
	type ReactNativeOptions,
	type ReactNativeStorage,
	reactNativeContexts,
	reactNativeInApp,
	storageKey,
	storageStore,
} from '../../src/runtime/react-native.ts';
import { STALE_SEND_MS } from '../../src/transport/queue.ts';
import { eventOf, FakeClock, fakeFetch, settle } from '../support/fakes.ts';

const DSN = 'https://pubkey@sentinel.example.com/4';
const KEY = '@didisouzacosta/sentinel:queue:sentinel.example.com:4';
/** A Hermes release-build stack: bytecode addresses, a native frame. */
const HERMES_STACK = [
	'TypeError: Cannot read property "total" of undefined',
	'    at applyCoupon (address at /private/var/containers/Bundle/Application/1F2E-AB/Shop.app/main.jsbundle:1:20481)',
	'    at map (native)',
	'    at onPress (address at /private/var/containers/Bundle/Application/1F2E-AB/Shop.app/main.jsbundle:1:20733)',
].join('\n');

type Handler = (error: unknown, isFatal?: boolean) => void;

interface FakeApp {
	env: ReactNativeEnv;
	previousCalls: Array<{ error: unknown; isFatal: boolean | undefined }>;
	handler: () => Handler;
	appState: (state: string) => void;
	tracker: () => {
		onUnhandled: (id: number, rejection: unknown) => void;
	} | null;
}

function fakeApp(
	clock: FakeClock,
	platform: NonNullable<ReactNativeEnv['platform']>,
	dev = false,
): FakeApp {
	const previousCalls: FakeApp['previousCalls'] = [];
	const previous: Handler = (error, isFatal) => previousCalls.push({ error, isFatal });
	let current: Handler = previous;
	const listeners: Array<(state: string) => void> = [];
	let tracker: ReturnType<FakeApp['tracker']> = null;
	const env: ReactNativeEnv = {
		errorUtils: {
			getGlobalHandler: () => current,
			setGlobalHandler: (handler) => {
				current = handler;
			},
		},
		hermes: {
			enablePromiseRejectionTracker: (options) => {
				tracker = options;
			},
			getRuntimeProperties: () => ({ 'OSS Release Version': '0.88.2' }),
		},
		appState: {
			addEventListener: (_type, listener) => {
				listeners.push(listener);
				return {
					remove: () => {
						listeners.splice(listeners.indexOf(listener), 1);
					},
				};
			},
		},
		platform,
		dev,
		setTimeout: (callback, ms) => clock.setTimeout(callback, ms),
		clearTimeout: (handle) => clock.clearTimeout(handle),
	};
	return {
		env,
		previousCalls,
		handler: () => current,
		appState: (state) => {
			for (const listener of [...listeners]) listener(state);
		},
		tracker: () => tracker,
	};
}

const IOS: NonNullable<ReactNativeEnv['platform']> = {
	OS: 'ios',
	Version: '27.2',
	constants: {
		systemName: 'iOS',
		osVersion: '27.2',
		interfaceIdiom: 'phone',
		reactNativeVersion: { major: 0, minor: 88, patch: 2 },
	},
};

/** A synchronous storage, like the Expo package's file (writes land before the crash). */
function memoryStorage(initial: Record<string, string> = {}) {
	const data = new Map(Object.entries(initial));
	const writes: string[] = [];
	const storage: ReactNativeStorage = {
		getItem: (key) => data.get(key) ?? null,
		setItem: (key, value) => {
			data.set(key, value);
			writes.push(value);
		},
	};
	const saved = () => {
		const raw = data.get(KEY);
		return raw ? (JSON.parse(raw).events as string[]).map((p) => JSON.parse(p)) : [];
	};
	return { storage, data, writes, saved };
}

function hermesError(): TypeError {
	const error = new TypeError('Cannot read property "total" of undefined');
	error.stack = HERMES_STACK;
	return error;
}

let current: SentinelApi<ReactNativeOptions> | null = null;

function setup(
	options: {
		answers?: Parameters<typeof fakeFetch>[0];
		platform?: NonNullable<ReactNativeEnv['platform']>;
		dev?: boolean;
	} = {},
) {
	const clock = new FakeClock();
	const app = fakeApp(clock, options.platform ?? IOS, options.dev);
	const { fetch, requests } = fakeFetch(options.answers);
	let id = 0;
	const sentinel = createSentinel(
		createReactNativeAdapter(() => app.env),
		{ clock, fetch, newEventId: () => (++id).toString(16).padStart(32, '0') },
	);
	current = sentinel;
	return { clock, app, sentinel, requests };
}

afterEach(async () => {
	await current?.close(10);
	current = null;
});

describe('react-native entry', () => {
	it('waits for consent by default (W6), keeping the events in storage meanwhile', async () => {
		const { sentinel, requests } = setup();
		const { storage, saved } = memoryStorage();
		sentinel.start({ dsn: DSN, release: 'shop@1.0.0+7', storage });
		await settle();
		sentinel.capture(new Error('before consent'));
		await settle();
		expect(requests).toHaveLength(0);
		expect(saved().map((e) => e.event_id)).toEqual(['00000000000000000000000000000001']);

		sentinel.grantConsent();
		await settle();
		expect(requests).toHaveLength(1);
		expect(saved()).toEqual([]);
	});

	it('captures a fatal error with Hermes frames by bundle name, saving it before React Native ends the app', async () => {
		// Offline: the send and the retry the fatal path makes both fail.
		const { clock, app, sentinel, requests } = setup({
			answers: [new Error('offline'), new Error('offline')],
		});
		const { storage, saved } = memoryStorage();
		sentinel.start({ dsn: DSN, release: 'shop@1.0.0+7', storage, consent: 'notRequired' });
		await settle();

		app.handler()(hermesError(), true);
		// Saved synchronously, while React Native's handler (the crash) still waits.
		expect(saved()).toHaveLength(1);
		expect(app.previousCalls).toHaveLength(0);
		await settle();

		const event = eventOf(requests[0]?.body ?? '');
		expect(event).toMatchObject({
			level: 'fatal',
			platform: 'javascript',
			release: 'shop@1.0.0+7',
		});
		const value = (event.exception as { values: Array<Record<string, unknown>> }).values[0];
		expect(value?.mechanism).toEqual({ type: 'onerror', handled: false });
		expect((value?.stacktrace as { frames: unknown[] } | undefined)?.frames).toEqual([
			{ function: 'onPress', filename: 'main.jsbundle', lineno: 1, colno: 20733, in_app: true },
			{ function: 'map', filename: 'native', in_app: false },
			{ function: 'applyCoupon', filename: 'main.jsbundle', lineno: 1, colno: 20481, in_app: true },
		]);
		expect(JSON.stringify(event)).not.toContain('1F2E-AB');
		// The send failed: handed on once fatalFlushMs passes, the event saved for the next launch.
		expect(app.previousCalls).toHaveLength(0);
		await clock.advance(2000);
		expect(app.previousCalls).toEqual([{ error: expect.any(TypeError), isFatal: true }]);
		expect(saved()).toHaveLength(1);
	});

	it('hands a fatal error on after fatalFlushMs when the send hangs', async () => {
		const { clock, app, sentinel } = setup({
			answers: [() => new Promise<never>(() => {}) as unknown as Response],
		});
		sentinel.start({ dsn: DSN, consent: 'notRequired', fatalFlushMs: 500 });
		app.handler()(new Error('stuck'), true);
		await clock.advance(499);
		expect(app.previousCalls).toHaveLength(0);
		await clock.advance(1);
		expect(app.previousCalls).toHaveLength(1);
		current = null; // the send never settles: nothing left to flush on close
	});

	it('hands a non-fatal error on at once, as an error', async () => {
		const { app, sentinel, requests } = setup();
		sentinel.start({ dsn: DSN, consent: 'notRequired' });
		app.handler()(new Error('soft'), false);
		expect(app.previousCalls).toHaveLength(1);
		await settle();
		expect(eventOf(requests[0]?.body ?? '')).toMatchObject({ level: 'error' });
	});

	it('sends what an earlier launch saved first, then forgets it once accepted', async () => {
		const saved = JSON.stringify({
			event_id: 'a'.repeat(32),
			level: 'fatal',
			platform: 'javascript',
		});
		const { storage, saved: stored } = memoryStorage({
			[KEY]: JSON.stringify({ v: 1, events: [saved, 'not json'] }),
		});
		const { sentinel, requests } = setup();
		sentinel.start({ dsn: DSN, consent: 'notRequired', storage });
		sentinel.capture(new Error('this launch'));
		await settle();
		expect(requests.map((r) => eventOf(r.body).event_id)).toEqual([
			'a'.repeat(32),
			'00000000000000000000000000000001',
		]);
		expect(stored()).toEqual([]);
	});

	it('never overwrites saved events with a capture made while an async storage is still reading', async () => {
		const data = new Map([
			[KEY, JSON.stringify({ v: 1, events: [JSON.stringify({ event_id: 'b'.repeat(32) })] })],
		]);
		let release: () => void = () => {};
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const storage: ReactNativeStorage = {
			getItem: async (key) => {
				await gate;
				return data.get(key) ?? null;
			},
			setItem: async (key, value) => {
				data.set(key, value);
			},
		};
		const { sentinel } = setup();
		sentinel.start({ dsn: DSN, storage });
		sentinel.capture(new Error('early'));
		await settle();
		expect(JSON.parse(data.get(KEY) ?? '{}').events).toHaveLength(1);
		release();
		await settle();
		const ids = (JSON.parse(data.get(KEY) ?? '{}').events as string[]).map(
			(p) => JSON.parse(p).event_id,
		);
		expect(ids).toEqual(['b'.repeat(32), '00000000000000000000000000000001']);
	});

	it('forgets the saved events on revokeConsent', async () => {
		const { sentinel } = setup();
		const { storage, saved } = memoryStorage();
		sentinel.start({ dsn: DSN, storage });
		await settle();
		sentinel.capture(new Error('x'));
		expect(saved()).toHaveLength(1);
		sentinel.revokeConsent();
		expect(saved()).toEqual([]);
	});

	it('revokeConsent during a send leaves nothing saved, even when the send then fails', async () => {
		let answer: (response: Response) => void = () => {};
		const { sentinel, requests } = setup({
			answers: [
				() =>
					new Promise<Response>((resolve) => {
						answer = resolve;
					}) as unknown as Response,
			],
		});
		const { storage, saved } = memoryStorage();
		sentinel.start({ dsn: DSN, storage, consent: 'notRequired' });
		await settle();
		sentinel.capture(new Error('in flight'));
		await settle();
		expect(requests).toHaveLength(1);
		sentinel.revokeConsent();
		expect(saved()).toEqual([]);
		answer(new Response('', { status: 503 }));
		await settle();
		expect(saved()).toEqual([]);
	});

	it('a send stuck past the stale limit after revokeConsent is never sent again', async () => {
		const { clock, sentinel, requests } = setup({
			answers: [() => new Promise<never>(() => {}) as unknown as Response, new Response('{}')],
		});
		const { storage, saved } = memoryStorage();
		sentinel.start({ dsn: DSN, storage, consent: 'notRequired' });
		sentinel.capture(new Error('in flight'));
		await settle();
		expect(requests).toHaveLength(1);
		sentinel.revokeConsent();
		sentinel.grantConsent();
		clock.time += STALE_SEND_MS + 1000;
		await sentinel.flush(1000);
		expect(requests).toHaveLength(1);
		expect(saved()).toEqual([]);
	});

	it('revokeConsent before start forgets what an earlier run saved', async () => {
		const old = JSON.stringify({ event_id: 'a'.repeat(32), message: 'old' });
		const { storage, saved } = memoryStorage({ [KEY]: JSON.stringify({ v: 1, events: [old] }) });
		const { sentinel, requests } = setup();
		sentinel.revokeConsent();
		sentinel.start({ dsn: DSN, storage });
		expect(saved()).toEqual([]);
		sentinel.grantConsent();
		await settle();
		expect(requests).toHaveLength(0);
	});

	it('leaves a queue saved in a newer format alone', async () => {
		const { storage, data } = memoryStorage({ [KEY]: '{"v":2,"events":["x"]}' });
		const { sentinel, requests } = setup();
		sentinel.start({ dsn: DSN, storage, consent: 'notRequired' });
		sentinel.capture(new Error('kept in memory'));
		await settle();
		expect(requests).toHaveLength(1);
		expect(data.get(KEY)).toBe('{"v":2,"events":["x"]}');
	});

	it('keeps one queue per Sentinel host', () => {
		const staging = parseDsn('https://k@staging.example.com/4');
		const production = parseDsn('https://k@sentinel.example.com/4');
		if (!staging || !production) throw new Error('bad test DSN');
		expect(storageKey(staging)).not.toBe(storageKey(production));
	});

	it('revokeConsent before an async storage is read drops what it then reads', async () => {
		const data = new Map([
			[KEY, JSON.stringify({ v: 1, events: [JSON.stringify({ event_id: 'c'.repeat(32) })] })],
		]);
		let release: () => void = () => {};
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const storage: ReactNativeStorage = {
			getItem: async (key) => {
				await gate;
				return data.get(key) ?? null;
			},
			setItem: async (key, value) => {
				data.set(key, value);
			},
		};
		const { sentinel, requests } = setup();
		sentinel.start({ dsn: DSN, storage });
		sentinel.revokeConsent();
		release();
		await settle();
		expect(JSON.parse(data.get(KEY) ?? '{}').events).toEqual([]);
		sentinel.grantConsent();
		await settle();
		expect(requests).toHaveLength(0);
	});

	it('keeps up to maxQueue saved events while consent is pending, not 10', async () => {
		const events = Array.from({ length: 25 }, (_, i) =>
			JSON.stringify({ event_id: i.toString(16).padStart(32, 'd') }),
		);
		const { storage, saved } = memoryStorage({ [KEY]: JSON.stringify({ v: 1, events }) });
		const { sentinel, requests } = setup();
		sentinel.start({ dsn: DSN, storage });
		expect(saved()).toHaveLength(25);
		sentinel.capture(new Error('one more'));
		expect(saved()).toHaveLength(26);
		sentinel.grantConsent();
		for (let i = 0; i < 10; i++) await settle();
		expect(requests).toHaveLength(26);
	});

	it('never erases the saved events when they cannot be read', async () => {
		const data = new Map([[KEY, '{"v":1,"events":["x"]}']]);
		const storage: ReactNativeStorage = {
			getItem: () => {
				throw new Error('I/O error');
			},
			setItem: (key, value) => {
				data.set(key, value);
			},
		};
		const { sentinel, requests } = setup();
		sentinel.start({ dsn: DSN, storage, consent: 'notRequired' });
		sentinel.capture(new Error('still sent'));
		await settle();
		expect(requests).toHaveLength(1);
		expect(data.get(KEY)).toBe('{"v":1,"events":["x"]}');
	});

	it('a second fatal during the wait joins the first: React Native hears both, once each, after one wait', async () => {
		const { clock, app, sentinel } = setup({
			answers: [() => new Promise<never>(() => {}) as unknown as Response],
		});
		sentinel.start({ dsn: DSN, consent: 'notRequired', fatalFlushMs: 500 });
		const first = new Error('first');
		const second = new Error('second');
		app.handler()(first, true);
		await clock.advance(200);
		app.handler()(second, true);
		await clock.advance(299);
		expect(app.previousCalls).toHaveLength(0);
		await clock.advance(1);
		expect(app.previousCalls.map((call) => call.error)).toEqual([first, second]);
		current = null;
	});

	it('caps fatalFlushMs at 10 s', async () => {
		const { clock, app, sentinel } = setup({
			answers: [() => new Promise<never>(() => {}) as unknown as Response],
		});
		sentinel.start({ dsn: DSN, consent: 'notRequired', fatalFlushMs: 60_000 });
		app.handler()(new Error('stuck'), true);
		await clock.advance(10_000);
		expect(app.previousCalls).toHaveLength(1);
		current = null;
	});

	it('captures promise rejections through the Hermes tracker, in release too', async () => {
		const { app, sentinel, requests } = setup();
		sentinel.start({ dsn: DSN, consent: 'notRequired' });
		app.tracker()?.onUnhandled(1, new Error('rejected'));
		await settle();
		const event = eventOf(requests[0]?.body ?? '');
		const value = (event.exception as { values: Array<Record<string, unknown>> }).values[0];
		expect(value?.mechanism).toEqual({ type: 'onunhandledrejection', handled: false });
		// Release: nothing goes to React Native's handler (it would end the app or warn for nothing).
		expect(app.previousCalls).toHaveLength(0);
	});

	it('in dev, still shows a rejection in the LogBox through the previous handler, as non-fatal', () => {
		const { app, sentinel } = setup({ dev: true });
		sentinel.start({ dsn: DSN, consent: 'notRequired' });
		app.tracker()?.onUnhandled(2, 'nope');
		expect(app.previousCalls).toEqual([{ error: 'nope', isFatal: false }]);
	});

	it('records app state changes and retries the queue when the app comes back', async () => {
		const { clock, app, sentinel, requests } = setup({ answers: [new Error('offline')] });
		sentinel.start({ dsn: DSN, consent: 'notRequired' });
		sentinel.capture(new Error('while offline'));
		await settle();
		expect(requests).toHaveLength(1);
		app.appState('background');
		app.appState('active');
		await clock.advance(0);
		expect(requests).toHaveLength(2);
		const event = eventOf(requests[1]?.body ?? '');
		expect(event.event_id).toBe('00000000000000000000000000000001');
		// Breadcrumbs belong to later captures.
		sentinel.capture(new Error('after'));
		await settle();
		expect(eventOf(requests[2]?.body ?? '').breadcrumbs).toMatchObject([
			{ category: 'app.lifecycle', data: { state: 'background' } },
			{ category: 'app.lifecycle', data: { state: 'active' } },
		]);
	});

	it('puts the previous global handler back on close', async () => {
		const { app, sentinel } = setup();
		sentinel.start({ dsn: DSN });
		const ours = app.handler();
		await sentinel.close(10);
		current = null;
		expect(app.handler()).not.toBe(ours);
		app.handler()(new Error('after close'), true);
		expect(app.previousCalls).toHaveLength(1);
	});
});

describe('react-native helpers', () => {
	it('names frames by the bundle file alone', () => {
		expect(bundleFileName('/var/containers/Bundle/Application/X/App.app/main.jsbundle')).toBe(
			'main.jsbundle',
		);
		expect(bundleFileName('address at index.android.bundle')).toBe('index.android.bundle');
		expect(bundleFileName('http://localhost:8081/index.bundle?platform=ios&dev=true')).toBe(
			'index.bundle',
		);
		expect(bundleFileName('native')).toBe('native');
		expect(reactNativeInApp('main.jsbundle')).toBe(true);
		expect(reactNativeInApp('native')).toBe(false);
		expect(reactNativeInApp('[native code]')).toBe(false);
	});

	it('describes the device without identifiers', () => {
		expect(reactNativeContexts({ platform: IOS, hermes: {} })).toEqual({
			os: { name: 'iOS', version: '27.2' },
			device: { family: 'phone' },
			runtime: { name: 'hermes', react_native: '0.88.2' },
		});
		const android = reactNativeContexts({
			platform: {
				OS: 'android',
				Version: 36,
				constants: {
					Release: '16',
					Model: 'Pixel 9',
					Manufacturer: 'Google',
					Brand: 'google',
					Serial: 'R58N123ABC',
					Fingerprint: 'google/tokay/tokay:16/BP2A/123:user/release-keys',
					uiMode: 'normal',
				},
			},
		});
		expect(android).toEqual({
			os: { name: 'Android', version: '16', api_level: 36 },
			device: { model: 'Pixel 9', manufacturer: 'Google' },
			runtime: { name: 'jsc' },
		});
		expect(JSON.stringify(android)).not.toMatch(/R58N|release-keys/);
	});

	it('keeps the newest saved events within the size limit', () => {
		const { storage, data } = memoryStorage();
		const store = storageStore(storage, KEY);
		const big = 'x'.repeat(MAX_SAVED_BYTES / 2 - 10);
		store.save([`"${big}1"`, `"${big}2"`, `"${big}3"`]);
		const events = JSON.parse(data.get(KEY) ?? '{}').events as string[];
		expect(events.map((e) => e.at(-2))).toEqual(['2', '3']);
	});

	it('writes one value at a time with an async storage, the newest last', async () => {
		const values: string[] = [];
		let open = 0;
		let most = 0;
		const storage: ReactNativeStorage = {
			getItem: () => null,
			setItem: async (_key, value) => {
				open++;
				most = Math.max(most, open);
				await settle();
				values.push(value);
				open--;
			},
		};
		const store = storageStore(storage, KEY);
		store.save(['"1"']);
		store.save(['"1"', '"2"']);
		store.save(['"1"', '"2"', '"3"']);
		await store.settled();
		expect(most).toBe(1);
		expect(JSON.parse(values.at(-1) ?? '{}').events).toEqual(['"1"', '"2"', '"3"']);
		expect(values).toHaveLength(2);
	});

	it('makes event ids without crypto.randomUUID (Hermes)', () => {
		const original = globalThis.crypto;
		Object.defineProperty(globalThis, 'crypto', { value: undefined, configurable: true });
		try {
			const id = defaultEventId();
			expect(id).toMatch(/^[0-9a-f]{32}$/);
			expect(defaultEventId()).not.toBe(id);
		} finally {
			Object.defineProperty(globalThis, 'crypto', { value: original, configurable: true });
		}
	});
});
