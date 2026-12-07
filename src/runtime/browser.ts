import type { SentinelOptions } from '../core/options.ts';
import { sanitizeUrl } from '../core/privacy.ts';
import {
	createSentinel,
	type RuntimeAdapter,
	type RuntimeHooks,
	type SentinelApi,
} from '../core/sentinel.ts';
import { parseDsn } from '../envelope/dsn.ts';

export interface BrowserOptions extends SentinelOptions {
	/**
	 * Automatic breadcrumbs (W7), both on by default: `navigation` (history
	 * changes, URLs masked) and `fetch` (failed requests only: method, masked
	 * URL, status). Never the console, clicks or typed text.
	 */
	breadcrumbs?: { navigation?: boolean; fetch?: boolean };
}

type Listener = (event: Event) => void;

interface EventTargetLike {
	addEventListener(type: string, listener: Listener): void;
	removeEventListener(type: string, listener: Listener): void;
}

/** The browser globals this entry uses; injectable so the hooks can be tested without a browser. */
export interface BrowserLike extends EventTargetLike {
	location?: { href: string; origin: string };
	navigator?: { userAgent?: string; sendBeacon?: (url: string, data: string) => boolean };
	document?: EventTargetLike & { visibilityState?: string };
	history?: {
		pushState: (...args: unknown[]) => void;
		replaceState: (...args: unknown[]) => void;
	};
	fetch?: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
}

/** Cross-origin scripts without `crossorigin` report only this, with no error and no location. */
const OPAQUE_SCRIPT_ERROR = /^Script error\.?$/;

function safe(run: () => void): void {
	try {
		run();
	} catch {
		// an automatic breadcrumb must never break the page
	}
}

/**
 * Frames from the page's own origin are the app's code; other origins (CDNs,
 * browser extensions) and `node_modules` (Vite's dev dependencies) are not.
 */
export function browserInApp(path: string | undefined, pageOrigin: string | undefined): boolean {
	if (!path || !pageOrigin) return false;
	if (path.includes('/node_modules/')) return false;
	try {
		return new URL(path).origin === pageOrigin;
	} catch {
		return false;
	}
}

/**
 * A script URL without query and fragment: stable across cache-busting
 * parameters, and the exact `fileUrl` a source map is uploaded under.
 */
export function scriptUrl(path: string): string {
	if (!/^https?:\/\//i.test(path)) return path;
	try {
		const url = new URL(path);
		url.search = '';
		url.hash = '';
		return url.href;
	} catch {
		return path;
	}
}

/** An error built from an `ErrorEvent` that carries no error object, keeping its location. */
function errorFromEvent(event: ErrorEvent): { name: string; message: string; stack: string } {
	const location = event.filename
		? `\n    at ${event.filename}:${event.lineno || 0}:${event.colno || 0}`
		: '';
	return { name: 'Error', message: event.message, stack: `Error: ${event.message}${location}` };
}

function requestTarget(input: unknown): { method: string; url: string } | null {
	if (typeof input === 'string') return { method: 'GET', url: input };
	if (input instanceof URL) return { method: 'GET', url: input.href };
	if (input && typeof input === 'object' && typeof (input as Request).url === 'string') {
		const request = input as Request;
		return { method: request.method || 'GET', url: request.url };
	}
	return null;
}

/**
 * Browser hooks (B1):
 * - `error` and `unhandledrejection` on the window are captured (level
 *   `error`: the page keeps running). Nothing is prevented: the browser still
 *   logs them. Cross-origin "Script error." without details is skipped.
 * - `pagehide`, and the page turning hidden, hand what is waiting to
 *   `navigator.sendBeacon`.
 * - Breadcrumbs: history navigation and failed `fetch` calls (W7).
 */
export function installBrowserHooks(
	g: BrowserLike,
	hooks: RuntimeHooks,
	options: BrowserOptions = { dsn: undefined },
): () => void {
	if (typeof g.addEventListener !== 'function') return () => {};
	const cleanups: Array<() => void> = [];
	const listen = (target: EventTargetLike, type: string, listener: Listener) => {
		target.addEventListener(type, listener);
		cleanups.push(() => target.removeEventListener(type, listener));
	};

	listen(g, 'error', (event) => {
		const errorEvent = event as ErrorEvent;
		let thrown: unknown = errorEvent.error;
		if (thrown === undefined || thrown === null) {
			const message = typeof errorEvent.message === 'string' ? errorEvent.message : '';
			if (!message || OPAQUE_SCRIPT_ERROR.test(message)) return;
			thrown = errorFromEvent(errorEvent);
		}
		hooks.captureUnhandled(thrown, 'onerror', 'error');
	});
	listen(g, 'unhandledrejection', (event) => {
		hooks.captureUnhandled(
			(event as PromiseRejectionEvent).reason,
			'onunhandledrejection',
			'error',
		);
	});

	const beacon = (url: string, body: string): boolean => {
		const nav = g.navigator;
		if (!nav || typeof nav.sendBeacon !== 'function') return false;
		return nav.sendBeacon(url, body);
	};
	listen(g, 'pagehide', () => {
		hooks.drainSync(beacon);
	});
	const doc = g.document;
	if (doc && typeof doc.addEventListener === 'function') {
		listen(doc, 'visibilitychange', () => {
			if (doc.visibilityState === 'hidden') hooks.drainSync(beacon);
		});
	}

	if (options.breadcrumbs?.navigation !== false) installNavigation(g, hooks, listen, cleanups);
	if (options.breadcrumbs?.fetch !== false) installFetch(g, hooks, options, cleanups);

	return () => {
		for (const cleanup of cleanups.splice(0).reverse()) safe(cleanup);
	};
}

function installNavigation(
	g: BrowserLike,
	hooks: RuntimeHooks,
	listen: (target: EventTargetLike, type: string, listener: Listener) => void,
	cleanups: Array<() => void>,
): void {
	const here = () => (g.location ? sanitizeUrl(g.location.href) : undefined);
	let last = here();
	const record = () =>
		safe(() => {
			const to = here();
			if (!to || to === last) return;
			hooks.addBreadcrumb({ category: 'navigation', data: { from: last ?? null, to } });
			last = to;
		});
	listen(g, 'popstate', record);
	listen(g, 'hashchange', record);
	const history = g.history;
	if (!history) return;
	for (const method of ['pushState', 'replaceState'] as const) {
		const original = history[method];
		if (typeof original !== 'function') continue;
		const wrapped = function (this: unknown, ...args: unknown[]) {
			const result = original.apply(this, args);
			record();
			return result;
		};
		history[method] = wrapped;
		// Restored only if nobody wrapped it after us.
		cleanups.push(() => {
			if (history[method] === wrapped) history[method] = original;
		});
	}
}

function installFetch(
	g: BrowserLike,
	hooks: RuntimeHooks,
	options: BrowserOptions,
	cleanups: Array<() => void>,
): void {
	const original = g.fetch;
	if (typeof original !== 'function') return;
	const sentinelPrefix = (() => {
		const dsn = parseDsn(options.dsn);
		return dsn ? `${dsn.origin}${dsn.pathPrefix}/api/` : null;
	})();
	const wrapped = function (this: unknown, input: RequestInfo | URL, init?: RequestInit) {
		const pending = original.call(this, input, init);
		safe(() => {
			const target = requestTarget(input);
			if (!target) return;
			const absolute = new URL(target.url, g.location?.href);
			if (sentinelPrefix && absolute.href.startsWith(sentinelPrefix)) return;
			const url = sanitizeUrl(absolute);
			if (!url) return;
			const method = (init?.method ?? target.method).toUpperCase();
			pending.then(
				(response) =>
					safe(() => {
						if (response.status < 400) return;
						hooks.addBreadcrumb({
							category: 'fetch',
							level: response.status >= 500 ? 'error' : 'warning',
							data: { method, url, status_code: response.status },
						});
					}),
				(error: unknown) =>
					safe(() => {
						// The page cancelled it (AbortController): not a failure.
						if ((error as { name?: unknown } | null)?.name === 'AbortError') return;
						hooks.addBreadcrumb({
							category: 'fetch',
							level: 'error',
							message: 'network error',
							data: { method, url },
						});
					}),
			);
		});
		return pending;
	};
	g.fetch = wrapped;
	cleanups.push(() => {
		if (g.fetch === wrapped) g.fetch = original;
	});
}

/** The adapter, reading the globals only when used (the module can be imported during SSR). */
export function createBrowserAdapter(
	globals: () => BrowserLike = () => globalThis as unknown as BrowserLike,
): RuntimeAdapter<BrowserOptions> {
	return {
		platform: 'javascript',
		contexts: () => ({}),
		normalizeFilename: scriptUrl,
		inApp: (path) => browserInApp(path, globals().location?.origin),
		defaultRequest: () => {
			const g = globals();
			if (!g.location) return undefined;
			const userAgent = g.navigator?.userAgent;
			return {
				url: g.location.href,
				...(userAgent ? { headers: { 'user-agent': userAgent } } : {}),
			};
		},
		requestMode: 'simple',
		defaultConsent: 'notRequired',
		install: (hooks, options) => installBrowserHooks(globals(), hooks, options),
	};
}

/**
 * The SDK for browsers. `Sentinel.start({ dsn, release })` once, as early as
 * possible on each page load. The page's CSP must allow the Sentinel origin
 * in `connect-src`.
 */
export const Sentinel: SentinelApi<BrowserOptions> = createSentinel(createBrowserAdapter());

export type { CaptureContext, Level, SentinelApi, SentinelOptions } from '../core/sentinel.ts';
export type { SentinelEvent } from '../model/event.ts';
