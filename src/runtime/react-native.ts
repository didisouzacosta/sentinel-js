import { AppState, Platform } from 'react-native';
import { Client } from '../core/client.ts';
import type { SentinelOptions } from '../core/options.ts';
import { type EventStore, PersistentClient } from '../core/persistent-client.ts';
import {
	createSentinel,
	DEFAULT_FLUSH_MS,
	type RuntimeAdapter,
	type RuntimeHooks,
	type SentinelApi,
} from '../core/sentinel.ts';
import type { Dsn } from '../envelope/dsn.ts';
import { DEFAULT_MAX_QUEUE } from '../transport/queue.ts';

/**
 * Where the events not yet sent are kept between launches: AsyncStorage,
 * MMKV, a file. Synchronous storage is better: a fatal error is written
 * before React Native ends the app.
 */
export interface ReactNativeStorage {
	getItem(key: string): string | null | undefined | Promise<string | null | undefined>;
	setItem(key: string, value: string): void | Promise<void>;
}

export interface ReactNativeOptions extends SentinelOptions {
	/** Keeps the queue across launches (R4). Without it, events wait only in memory. */
	storage?: ReactNativeStorage;
	/**
	 * After a fatal error, the longest wait to save and send it before React
	 * Native's own handler runs (the red screen in dev, the crash in
	 * release). Default 2000 ms.
	 */
	fatalFlushMs?: number;
}

type GlobalHandler = (error: unknown, isFatal?: boolean) => void;

/** The React Native globals and modules this entry uses; injectable so the hooks can be tested without a device. */
export interface ReactNativeEnv {
	errorUtils?: {
		getGlobalHandler(): GlobalHandler | undefined;
		setGlobalHandler(handler: GlobalHandler): void;
	};
	hermes?: {
		enablePromiseRejectionTracker?: (options: {
			allRejections: boolean;
			onUnhandled: (id: number, rejection: unknown) => void;
			onHandled: (id: number) => void;
		}) => void;
		getRuntimeProperties?: () => Record<string, unknown>;
	};
	appState?: {
		addEventListener(type: 'change', listener: (state: string) => void): { remove(): void };
	};
	platform?: { OS: string; Version?: string | number; constants?: Record<string, unknown> };
	/** `__DEV__` */
	dev?: boolean;
	setTimeout?: (callback: () => void, ms: number) => unknown;
	clearTimeout?: (handle: unknown) => void;
}

export const DEFAULT_FATAL_FLUSH_MS = 2000;
/** `fatalFlushMs` is capped: the app must still end. */
export const MAX_FATAL_FLUSH_MS = 10_000;
/** The most saved between launches; past it the oldest events go. */
export const MAX_SAVED_BYTES = 1024 * 1024;

const NATIVE_LOCATIONS = new Set(['native', '[native code]']);

/**
 * The bundle's file name alone: `…/App.app/main.jsbundle` → `main.jsbundle`,
 * `index.android.bundle`, Metro's `http://host:8081/index.bundle?platform=ios`
 * → `index.bundle`. The path carries device UUIDs; the name is the
 * `fileUrl` the source map is uploaded under (R6).
 */
export function bundleFileName(path: string): string {
	const clean = path.replace(/^address at /, '').replace(/[?#].*$/, '');
	if (NATIVE_LOCATIONS.has(clean)) return clean;
	const slash = clean.lastIndexOf('/');
	return slash === -1 ? clean : clean.slice(slash + 1);
}

/** Everything in the bundle is the app's (the server marks `node_modules` once mapped); native frames are not. */
export function reactNativeInApp(path: string | undefined): boolean {
	if (!path || NATIVE_LOCATIONS.has(path)) return false;
	return !path.includes('/node_modules/');
}

function text(value: unknown): string | undefined {
	return typeof value === 'string' && value ? value : undefined;
}

/**
 * `os`, `device` and `runtime` without anything that identifies the device
 * (R7): never Android's `Serial` or `Fingerprint`.
 */
export function reactNativeContexts(env: ReactNativeEnv): Record<string, Record<string, unknown>> {
	const platform = env.platform;
	const constants = platform?.constants ?? {};
	const contexts: Record<string, Record<string, unknown>> = {};
	if (platform?.OS === 'ios') {
		contexts.os = {
			name: text(constants.systemName) ?? 'iOS',
			version: text(constants.osVersion) ?? String(platform.Version ?? ''),
		};
		const family = text(constants.interfaceIdiom);
		if (family) contexts.device = { family };
	} else if (platform?.OS === 'android') {
		contexts.os = {
			name: 'Android',
			version: text(constants.Release) ?? String(platform.Version ?? ''),
			...(typeof platform.Version === 'number' ? { api_level: platform.Version } : {}),
		};
		const device: Record<string, unknown> = {};
		const model = text(constants.Model);
		const manufacturer = text(constants.Manufacturer);
		// `uiMode` tells a TV, car or watch apart; phones and tablets both say `normal`.
		const mode = text(constants.uiMode);
		if (mode && mode !== 'normal' && mode !== 'unknown') device.family = mode;
		if (model) device.model = model;
		if (manufacturer) device.manufacturer = manufacturer;
		if (Object.keys(device).length > 0) contexts.device = device;
	} else if (platform?.OS) {
		contexts.os = { name: platform.OS };
	}
	const runtime: Record<string, unknown> = { name: env.hermes ? 'hermes' : 'jsc' };
	const hermesVersion = text(env.hermes?.getRuntimeProperties?.()?.['OSS Release Version']);
	if (hermesVersion) runtime.version = hermesVersion;
	const rn = constants.reactNativeVersion as
		| { major?: number; minor?: number; patch?: number }
		| undefined;
	if (rn && typeof rn.major === 'number')
		runtime.react_native = `${rn.major}.${rn.minor ?? 0}.${rn.patch ?? 0}`;
	contexts.runtime = runtime;
	return contexts;
}

/** The storage key: one queue per project. */
export function storageKey(dsn: Dsn): string {
	// Host and project: a staging and a production DSN with the same project id keep apart.
	return `@didisouzacosta/sentinel:queue:${new URL(dsn.origin).host}:${dsn.projectId}`;
}

interface SavedQueue {
	v: 1;
	events: string[];
}

export interface PersistentStore extends EventStore {
	/** Settles once what was saved last is written (and the saved events were read). */
	settled(): Promise<void>;
}

/** The newest payloads that fit in `MAX_SAVED_BYTES` and `max` events, oldest first. */
function fitting(payloads: string[], max: number): string[] {
	const kept: string[] = [];
	let bytes = 0;
	for (let i = payloads.length - 1; i >= 0 && kept.length < max; i--) {
		const payload = payloads[i] as string;
		bytes += payload.length;
		if (bytes > MAX_SAVED_BYTES) break;
		kept.unshift(payload);
	}
	return kept;
}

/**
 * The app's storage as the client's event store (R4): one JSON value per
 * project. Writes run one at a time; while one is pending only the newest
 * value waits, so a slow AsyncStorage never writes an older queue last.
 */
export function storageStore(
	storage: ReactNativeStorage,
	key: string,
	max = DEFAULT_MAX_QUEUE,
): PersistentStore {
	let loaded: Promise<unknown> = Promise.resolve();
	let writing: Promise<void> | null = null;
	let next: string | null = null;

	const write = (value: string): Promise<void> | null => {
		let result: void | Promise<void>;
		try {
			result = storage.setItem(key, value);
		} catch {
			return null;
		}
		return result && typeof (result as Promise<void>).then === 'function'
			? (result as Promise<void>).then(
					() => undefined,
					() => undefined,
				)
			: null;
	};

	const pump = (): void => {
		if (writing || next === null) return;
		const value = next;
		next = null;
		const pending = write(value);
		if (!pending) {
			pump();
			return;
		}
		writing = pending.then(() => {
			writing = null;
			pump();
		});
	};

	return {
		load() {
			const parse = (raw: unknown): string[] => {
				if (typeof raw !== 'string' || raw === '') return [];
				let saved: Partial<SavedQueue> | null;
				try {
					saved = JSON.parse(raw) as Partial<SavedQueue> | null;
				} catch {
					return []; // not JSON: nothing to keep
				}
				// A format from a newer SDK (an update rolled back): not ours to overwrite.
				if (typeof saved?.v === 'number' && saved.v !== 1) throw new Error('unknown queue format');
				if (saved?.v !== 1 || !Array.isArray(saved.events)) return [];
				return saved.events.filter((payload): payload is string => typeof payload === 'string');
			};
			const raw = storage.getItem(key);
			if (raw && typeof (raw as Promise<unknown>).then === 'function') {
				const read = (raw as Promise<unknown>).then(parse);
				loaded = read.catch(() => undefined);
				return read;
			}
			return parse(raw);
		},
		save(payloads) {
			const value: SavedQueue = { v: 1, events: fitting(payloads, max) };
			next = JSON.stringify(value);
			pump();
		},
		async settled() {
			await loaded;
			// The client saves right after reading; let it run first.
			await Promise.resolve();
			while (writing) await writing;
		},
	};
}

function delay(env: ReactNativeEnv, ms: number): { done: Promise<void>; cancel: () => void } {
	const set =
		env.setTimeout ?? ((callback: () => void, wait: number) => setTimeout(callback, wait));
	const clear =
		env.clearTimeout ??
		((handle: unknown) => clearTimeout(handle as Parameters<typeof clearTimeout>[0]));
	let handle: unknown;
	const done = new Promise<void>((resolve) => {
		handle = set(resolve, ms);
	});
	return { done, cancel: () => clear(handle) };
}

/**
 * React Native hooks (R2, R3, R5):
 * - the global handler (`ErrorUtils`) captures every uncaught error and then
 *   calls the previous one; after a fatal error, only once the event is
 *   saved and sent, or after `fatalFlushMs`;
 * - Hermes' promise rejection tracker, in dev and release;
 * - the app coming back to the foreground retries the queue; app state
 *   changes become breadcrumbs.
 */
export function installReactNativeHooks(
	env: ReactNativeEnv,
	hooks: RuntimeHooks,
	options: ReactNativeOptions = { dsn: undefined },
	store?: PersistentStore,
): () => void {
	const state = { disposed: false };
	const cleanups: Array<() => void> = [];
	const fatalWait = Math.min(
		MAX_FATAL_FLUSH_MS,
		Math.max(0, Number(options.fatalFlushMs ?? DEFAULT_FATAL_FLUSH_MS) || 0),
	);
	/** Fatal errors waiting to be handed on; another fatal during the wait joins them. */
	let fatals: unknown[] | null = null;

	const errorUtils = env.errorUtils;
	let previous: GlobalHandler | undefined;
	if (errorUtils && typeof errorUtils.setGlobalHandler === 'function') {
		previous = errorUtils.getGlobalHandler?.();
		const handler: GlobalHandler = (error, isFatal) => {
			if (state.disposed) {
				previous?.(error, isFatal);
				return;
			}
			hooks.captureUnhandled(error, 'onerror', isFatal ? 'fatal' : 'error');
			if (!isFatal) {
				previous?.(error, isFatal);
				return;
			}
			// React Native ends the app in release: save and send first, within `fatalFlushMs`.
			if (fatals) {
				fatals.push(error);
				return;
			}
			fatals = [error];
			const handOn = () => {
				const waiting = fatals ?? [];
				fatals = null;
				for (const fatal of waiting) {
					try {
						previous?.(fatal, true);
					} catch {
						// React Native's handler ends the app; a throw here must not loop back into this one
					}
				}
			};
			const timer = delay(env, fatalWait);
			void timer.done.then(handOn);
			const started = Date.now();
			void (async () => {
				try {
					await hooks.restored();
					await store?.settled();
					await hooks.flush(Math.max(0, fatalWait - (Date.now() - started)));
				} catch {
					// hand on regardless
				}
				timer.cancel();
				handOn();
			})();
		};
		errorUtils.setGlobalHandler(handler);
		cleanups.push(() => {
			if (errorUtils.getGlobalHandler?.() === handler && previous)
				errorUtils.setGlobalHandler(previous);
		});
	}

	// The tracker cannot be removed once enabled: after `close` its callbacks do nothing.
	const enableTracker = env.hermes?.enablePromiseRejectionTracker;
	if (typeof enableTracker === 'function') {
		try {
			enableTracker.call(env.hermes, {
				allRejections: true,
				onUnhandled: (_id, rejection) => {
					if (state.disposed) return;
					hooks.captureUnhandled(rejection, 'onunhandledrejection', 'error');
					// In dev the LogBox keeps showing it, as React Native's own tracker does.
					if (env.dev && previous) {
						try {
							previous(rejection, false);
						} catch {
							// never break the app over a warning
						}
					}
				},
				onHandled: () => {},
			});
		} catch {
			// Hermes refused: promise rejections are not captured
		}
	}

	const appState = env.appState;
	if (appState && typeof appState.addEventListener === 'function') {
		let last: string | undefined;
		try {
			const subscription = appState.addEventListener('change', (next) => {
				if (state.disposed || next === last) return;
				last = next;
				hooks.addBreadcrumb({ category: 'app.lifecycle', data: { state: next } });
				if (next === 'active') void hooks.flush(DEFAULT_FLUSH_MS);
			});
			cleanups.push(() => subscription.remove());
		} catch {
			// no AppState: the queue still retries on its own timer
		}
	}

	return () => {
		state.disposed = true;
		for (const cleanup of cleanups.splice(0).reverse()) {
			try {
				cleanup();
			} catch {
				// keep removing the rest
			}
		}
	};
}

interface ReactNativeGlobals {
	ErrorUtils?: ReactNativeEnv['errorUtils'];
	HermesInternal?: ReactNativeEnv['hermes'];
	__DEV__?: boolean;
}

/** The environment of the running app. */
export function defaultReactNativeEnv(): ReactNativeEnv {
	const g = globalThis as unknown as ReactNativeGlobals;
	const env: ReactNativeEnv = {
		platform: Platform as unknown as NonNullable<ReactNativeEnv['platform']>,
		appState: AppState as unknown as NonNullable<ReactNativeEnv['appState']>,
		dev: g.__DEV__ === true,
	};
	if (g.ErrorUtils) env.errorUtils = g.ErrorUtils;
	if (g.HermesInternal) env.hermes = g.HermesInternal;
	return env;
}

/** The adapter; `env` is read when the SDK starts. */
export function createReactNativeAdapter(
	env: () => ReactNativeEnv = defaultReactNativeEnv,
): RuntimeAdapter<ReactNativeOptions> {
	let store: PersistentStore | undefined;
	return {
		platform: 'javascript',
		contexts: () => reactNativeContexts(env()),
		normalizeFilename: bundleFileName,
		inApp: reactNativeInApp,
		defaultConsent: 'required',
		createClient: (options, deps) => {
			if (!options.storage) {
				store = undefined;
				return new Client(options, deps);
			}
			store = storageStore(
				options.storage,
				storageKey(deps.dsn),
				options.maxQueue ?? DEFAULT_MAX_QUEUE,
			);
			return new PersistentClient(options, deps, store);
		},
		install: (hooks, options) => installReactNativeHooks(env(), hooks, options, store),
	};
}

/**
 * The SDK for React Native (Hermes), with or without Expo. Call
 * `Sentinel.start({ dsn, release, storage })` once, at the top of the app's
 * entry file. Nothing is sent before `Sentinel.grantConsent()` unless
 * `consent: 'notRequired'` (W6). With Expo, `@didisouzacosta/sentinel-expo`
 * fills storage and release in.
 */
export const Sentinel: SentinelApi<ReactNativeOptions> = createSentinel(createReactNativeAdapter());

export type { CaptureContext, Level, SentinelApi, SentinelOptions } from '../core/sentinel.ts';
export type { SentinelEvent } from '../model/event.ts';
