import {
	createSentinel,
	type RuntimeAdapter,
	type RuntimeHooks,
	type SentinelApi,
} from '../core/sentinel.ts';
import { anonymizeHome, type FilenameNormalizer } from '../stack/parse.ts';
import { type Clock, systemClock } from '../transport/queue.ts';

/** How long an exiting process waits for its events to be sent (R10, same as Node). */
export const EXIT_FLUSH_MS = 2000;

/**
 * The part of the `Deno` namespace the SDK uses. None of it needs a
 * permission, so the SDK runs with `--allow-net=<DSN host>` alone and never
 * makes Deno prompt (R10).
 */
export interface DenoLike {
	version: { deno: string };
	build: { os: string };
	mainModule?: string;
	exit(code: number): never;
	unrefTimer?(id: number): void;
}

/** The global `error`, `unhandledrejection` and `beforeunload` events, as Deno dispatches them. */
export interface GlobalEventsLike {
	addEventListener(type: string, listener: (event: Event) => void): void;
	removeEventListener(type: string, listener: (event: Event) => void): void;
}

function denoNamespace(): DenoLike | undefined {
	return (globalThis as { Deno?: DenoLike }).Deno;
}

/**
 * Paths become stable and anonymous before they leave the process (D7).
 * Deno can only give the working directory and the home directory with
 * `--allow-read` and `--allow-env`, so the main module's folder stands in for
 * the working directory: paths under it become relative. Other paths under a
 * usual home folder start with `~`. The home folder is replaced first, so a
 * main module at `/` or `/home/main.ts` cannot bring a user name back.
 */
export function denoPathNormalizer(mainModule: string | undefined): FilenameNormalizer {
	let base = '';
	if (mainModule?.startsWith('file://')) {
		try {
			const path = decodeURIComponent(new URL(mainModule).pathname);
			// `/C:/app/main.ts` → `C:/app/main.ts`, as the stack parser does
			const native = /^\/[A-Za-z]:\//.test(path) ? path.slice(1) : path;
			base = native.slice(0, native.lastIndexOf('/') + 1);
		} catch {
			base = '';
		}
	}
	// Windows paths compare case-insensitively (`c:/app` and `C:/app` are the same folder).
	const windows = /^[A-Za-z]:\//.test(base);
	const key = (path: string) => (windows ? path.toLowerCase() : path);
	const anonymousBase = base ? anonymizeHome(base) : '';
	return (raw) => {
		const path = anonymizeHome(raw);
		if (anonymousBase && key(path).startsWith(key(anonymousBase))) {
			return path.slice(anonymousBase.length);
		}
		return path;
	};
}

/**
 * Retry timers must not keep a finished script alive. Deno 2.9 returns a
 * Node-style `Timeout` with `unref()`; earlier 2.x versions return a number
 * for `Deno.unrefTimer`.
 */
export function denoClock(deno: DenoLike | undefined): Clock {
	return {
		now: () => Date.now(),
		setTimeout: (callback, ms, background = false) => {
			const handle = globalThis.setTimeout(callback, ms) as unknown;
			if (!background) return handle;
			try {
				const unref = (handle as { unref?: () => void } | null)?.unref;
				if (typeof unref === 'function') unref.call(handle);
				else if (typeof handle === 'number') deno?.unrefTimer?.(handle);
			} catch {
				// a timer the runtime cannot unref
			}
			return handle;
		},
		clearTimeout: systemClock.clearTimeout,
	};
}

function printUnhandled(error: unknown, inPromise: boolean): void {
	try {
		// Deno's own wording, since the SDK stops Deno from printing it.
		console.error(inPromise ? 'error: Uncaught (in promise)' : 'error: Uncaught', error);
	} catch {
		// stderr closed
	}
}

/**
 * Deno hooks (R10), on the global event target:
 * - `error` (an uncaught throw) and `unhandledrejection` (a rejection nobody
 *   handled, including a throw at the top level of the main module) are
 *   captured. Deno exits on them unless a listener calls `preventDefault()`.
 *   The SDK calls it so the event can be sent, then prints the error like
 *   Deno, flushes for up to 2 s and exits with code 1: the same outcome,
 *   just later.
 * - When the app's own listener calls `preventDefault()` (before or after
 *   the SDK's), the app keeps running: the event goes as `error`, not
 *   `fatal`, and the SDK does not exit.
 * - `beforeunload` (the event loop ran out of work) flushes once, keeping the
 *   loop alive until the flush ends.
 * - In a Web Worker, `Deno.exit` would end only the worker and hide the crash
 *   from the parent. There, after the flush, the SDK removes its listeners and
 *   throws the error again, so it reaches the parent's `onerror` as without
 *   the SDK.
 */
export function installDenoHooks(
	target: GlobalEventsLike,
	deno: DenoLike,
	hooks: RuntimeHooks,
	inWorker = false,
): () => void {
	let exiting = false;
	let flushedBeforeUnload = false;

	const handle = (event: Event, thrown: unknown, mechanismType: string, inPromise: boolean) => {
		if (exiting) {
			// Another error while the first is being sent: keep Deno from exiting before the flush ends.
			hooks.captureUnhandled(thrown, mechanismType);
			event.preventDefault();
			return;
		}
		if (event.defaultPrevented) {
			hooks.captureUnhandled(thrown, mechanismType, 'error');
			return;
		}
		// Listeners run synchronously; whether the app also called preventDefault is known right after.
		let appPrevented = false;
		const original = event.preventDefault;
		try {
			event.preventDefault = () => {
				appPrevented = true;
				original.call(event);
			};
		} catch {
			// a frozen event: the app's call cannot be seen
		}
		original.call(event);
		queueMicrotask(() => {
			if (appPrevented) {
				hooks.captureUnhandled(thrown, mechanismType, 'error');
				return;
			}
			hooks.captureUnhandled(thrown, mechanismType);
			// Two errors in the same tick: the first one already started the exit.
			if (exiting) return;
			exiting = true;
			if (inWorker) {
				void hooks.flush(EXIT_FLUSH_MS).finally(() => {
					uninstall();
					rethrowLater(thrown);
				});
				return;
			}
			// Printed first: if the process is killed during the flush, the error is still in the logs.
			printUnhandled(thrown, inPromise);
			void hooks.flush(EXIT_FLUSH_MS).finally(() => {
				deno.exit(1);
			});
		});
	};

	const onError = (event: Event) => {
		const { error, message } = event as ErrorEvent;
		handle(event, error === undefined ? valueFromMessage(message) : error, 'onerror', false);
	};
	const onRejection = (event: Event) => {
		handle(event, (event as PromiseRejectionEvent).reason, 'onunhandledrejection', true);
	};
	const onBeforeUnload = (event: Event) => {
		if (exiting || flushedBeforeUnload) return;
		flushedBeforeUnload = true;
		event.preventDefault();
		void hooks.flush(EXIT_FLUSH_MS);
	};

	const uninstall = () => {
		target.removeEventListener('error', onError);
		target.removeEventListener('unhandledrejection', onRejection);
		target.removeEventListener('beforeunload', onBeforeUnload);
	};
	target.addEventListener('error', onError);
	target.addEventListener('unhandledrejection', onRejection);
	target.addEventListener('beforeunload', onBeforeUnload);
	return uninstall;
}

/**
 * An ErrorEvent without an error value: `throw undefined` in Deno comes as
 * the message `Uncaught undefined`, which stays `undefined`; another message
 * (an event dispatched by hand) is kept without Deno's `Uncaught ` prefix.
 */
export function valueFromMessage(message: unknown): unknown {
	if (typeof message !== 'string' || !message || message === 'Uncaught undefined') return undefined;
	return message.replace(/^Uncaught /, '');
}

/** Throws outside the SDK's listeners, so the runtime handles the error as if the SDK were not there. */
export function rethrowLater(thrown: unknown): void {
	globalThis.setTimeout(() => {
		throw thrown;
	}, 0);
}

function inWebWorker(): boolean {
	const scope = (globalThis as { WorkerGlobalScope?: unknown }).WorkerGlobalScope;
	return typeof scope === 'function' && globalThis instanceof (scope as new () => unknown);
}

const deno = denoNamespace();

export const denoAdapter: RuntimeAdapter = {
	platform: 'javascript',
	contexts: () => ({
		runtime: { name: 'deno', version: deno?.version.deno },
		os: { name: deno?.build.os },
	}),
	normalizeFilename: denoPathNormalizer(deno?.mainModule),
	install: (hooks) =>
		deno
			? installDenoHooks(globalThis as unknown as GlobalEventsLike, deno, hooks, inWebWorker())
			: () => {},
};

/** The SDK for Deno 2+. `Sentinel.start({ dsn })` once at startup; needs only `--allow-net=<DSN host>`. */
export const Sentinel: SentinelApi = createSentinel(denoAdapter, { clock: denoClock(deno) });

export type { CaptureContext, Level, SentinelApi, SentinelOptions } from '../core/sentinel.ts';
export type { SentinelEvent } from '../model/event.ts';
