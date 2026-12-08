import { parseDsn } from '../envelope/dsn.ts';
import type { Level, Mechanism } from '../model/event.ts';
import type { FilenameNormalizer, InAppRule } from '../stack/parse.ts';
import { type Clock, systemClock } from '../transport/queue.ts';
import type { FetchLike, RequestMode } from '../transport/transport.ts';
import { Client, type ClientDeps } from './client.ts';
import { type CaptureContext, isMessageInput, type SentinelOptions } from './options.ts';
import type { RequestInput } from './privacy.ts';
import { type BreadcrumbInput, type Primitive, Scope } from './scope.ts';
import { createWarner } from './warn.ts';

export const DEFAULT_FLUSH_MS = 2000;

/** What a runtime entry (`/node`, `/deno`, `/cloudflare`, `/browser`) plugs into the shared facade. */
export interface RuntimeAdapter<O extends SentinelOptions = SentinelOptions> {
	/** Event `platform`: `node` or `javascript`. */
	platform: string;
	/** `runtime` and `os` contexts added to every event. */
	contexts: () => Record<string, Record<string, unknown>>;
	normalizeFilename?: FilenameNormalizer;
	inApp?: InAppRule;
	/** Request context for events captured without one (the browser's page). */
	defaultRequest?: () => RequestInput | undefined;
	/** Default `auth-header`; the browser uses `simple` (see `RequestMode`). */
	requestMode?: RequestMode;
	/** Used when `options.consent` is not set. Default `notRequired`. */
	defaultConsent?: 'required' | 'notRequired';
	/**
	 * Builds the client instead of a plain `Client` (React Native: a
	 * `PersistentClient` when the app passes storage). Called once by `start`.
	 */
	createClient?: (options: O, deps: ClientDeps) => Client;
	/** Installs the runtime's hooks for unhandled errors; returns the function that removes them. */
	install?: (hooks: RuntimeHooks, options: O) => () => void;
}

export interface RuntimeHooks {
	/**
	 * Captures an error nobody caught (`handled: false`), always as an error
	 * (never through the `{ message }` rule). `level`: `fatal` when the
	 * process is about to stop, `error` when it keeps running.
	 */
	captureUnhandled: (thrown: unknown, mechanismType: string, level?: Level) => string;
	flush: (timeoutMs: number) => Promise<boolean>;
	/** Records an automatic breadcrumb (navigation, failed fetch). */
	addBreadcrumb: (breadcrumb: BreadcrumbInput) => void;
	/**
	 * Sends what is waiting through `send(url, body)`, synchronously, as the
	 * page hides or closes. `ignoreBackoff` (default `true`): also during a
	 * network backoff; never during a rate limit.
	 */
	drainSync: (send: (url: string, body: string) => boolean, ignoreBackoff?: boolean) => number;
	/** Settles once the events an earlier launch saved are back in the queue (at once without a store). */
	restored: () => Promise<void>;
}

export interface SentinelApi<O extends SentinelOptions = SentinelOptions> {
	/** Starts the SDK. Returns `false` (and stays off) when the DSN is missing or invalid. */
	start(options: O): boolean;
	/**
	 * Captures an error (or any thrown value), or a message with
	 * `capture({ message, level })`. Returns the event id, or `''` when the SDK
	 * is off or `beforeSend` dropped it. Returns right away; never throws.
	 */
	capture(errorOrMessage: unknown, context?: CaptureContext): string;
	addBreadcrumb(breadcrumb: BreadcrumbInput): void;
	setTag(key: string, value: Primitive | undefined): void;
	setTags(tags: Record<string, Primitive | undefined>): void;
	/** Only `id` is kept (D20). `null` clears it. */
	setUser(user: { id: string | number } | null): void;
	setContext(name: string, context: Record<string, unknown> | null): void;
	/**
	 * Runs `callback` with a copy of the scope; captures made synchronously
	 * inside it use the copy. For work that awaits, pass a `CaptureContext`
	 * to `capture` instead.
	 */
	withScope<T>(callback: (scope: Scope) => T): T;
	/**
	 * Waits until queued events are sent (`true`) or `timeoutMs` passes
	 * (`false`). By default it retries a failed send right away (the caller is
	 * about to stop). `{ retryNow: false }` only sends what may be sent now
	 * and returns `false` as soon as the queue can only wait (Workers, after
	 * each request).
	 */
	flush(timeoutMs?: number, options?: { retryNow?: boolean }): Promise<boolean>;
	/** Flushes, then turns the SDK off and removes its runtime hooks. */
	close(timeoutMs?: number): Promise<boolean>;
	isEnabled(): boolean;
	/**
	 * With `consent: 'required'`: starts sending, the events that waited
	 * first. Not remembered across launches: call it on each start once the
	 * person agreed. May be called before `start`.
	 */
	grantConsent(): void;
	/** Stops sending and forgets the events not yet sent, until `grantConsent`. */
	revokeConsent(): void;
}

/** Test seams; not part of the public options. */
export interface SentinelInternals {
	clock?: Clock;
	newEventId?: () => string;
	fetch?: FetchLike;
}

/**
 * Started instances, oldest first, shared by every entry of this package:
 * `/hono` captures with whichever of `/node`, `/cloudflare` or `/deno` the
 * app started (the most recent one still running).
 */
const started: SentinelApi[] = [];

export function activeSentinel(): SentinelApi | null {
	return started.at(-1) ?? null;
}

/**
 * Errors already captured by a runtime layer (the Hono middleware), so an
 * outer layer (`withSentinel`) that sees the same rethrown object skips it.
 * Primitive throws cannot be tracked and may be captured by both.
 */
const captured = new WeakSet<object>();

export function markCaptured(error: unknown): void {
	if (typeof error === 'object' && error !== null) captured.add(error);
}

export function wasCaptured(error: unknown): boolean {
	return typeof error === 'object' && error !== null && captured.has(error);
}

/** Lets the same error object be captured again (React: a cached error thrown after a retry). */
export function forgetCaptured(error: unknown): void {
	if (typeof error === 'object' && error !== null) captured.delete(error);
}

/**
 * 32 hex characters. Hermes (React Native) has no `crypto.randomUUID`:
 * there it uses `Math.random` (an event id only has to be unique, not secret).
 */
export function defaultEventId(): string {
	const c = (globalThis as { crypto?: Partial<Crypto> }).crypto;
	if (c?.randomUUID) return c.randomUUID().replace(/-/g, '');
	let id = '';
	for (let i = 0; i < 32; i++) id += Math.floor(Math.random() * 16).toString(16);
	return id;
}

/** Builds the `Sentinel` facade for one runtime. Every public method is guarded: none throws (R13). */
export function createSentinel<O extends SentinelOptions = SentinelOptions>(
	adapter: RuntimeAdapter<O>,
	internals: SentinelInternals = {},
): SentinelApi<O> {
	const clock = internals.clock ?? systemClock;
	const warn = createWarner(() => clock.now());
	let client: Client | null = null;
	let scope = new Scope(() => clock.now());
	let uninstall: (() => void) | null = null;
	/** `grantConsent`/`revokeConsent` called before `start`. */
	let consentChoice: boolean | null = null;

	const guard = <T>(fallback: T, run: () => T): T => {
		try {
			return run();
		} catch (error) {
			warn(`internal error: ${error instanceof Error ? error.message : String(error)}`);
			return fallback;
		}
	};

	const captureWith = (target: Scope, value: unknown, context?: CaptureContext): string => {
		if (!client) return '';
		if (isMessageInput(value))
			return client.captureMessage(value.message, value.level, target, context);
		return client.captureError(value, target, context);
	};

	const api: SentinelApi<O> = {
		start(options) {
			return guard(false, () => {
				if (client) {
					warn('Sentinel.start called twice: the second call was ignored');
					return true;
				}
				const dsn = parseDsn(options?.dsn);
				if (!dsn) {
					warn('missing or invalid DSN: the SDK stays off');
					return false;
				}
				const fetchFn = internals.fetch ?? options.fetch ?? globalThis.fetch?.bind(globalThis);
				if (typeof fetchFn !== 'function') {
					warn('no fetch in this runtime: the SDK stays off');
					return false;
				}
				const consentRequired = (options.consent ?? adapter.defaultConsent) === 'required';
				const deps: ConstructorParameters<typeof Client>[1] = {
					dsn,
					platform: adapter.platform,
					runtimeContexts: () => guard({}, adapter.contexts),
					normalizeFilename: adapter.normalizeFilename ?? ((path) => path),
					consented: consentChoice ?? !consentRequired,
					fetch: fetchFn,
					clock,
					newEventId: internals.newEventId ?? defaultEventId,
					warn,
				};
				if (adapter.inApp) deps.inApp = adapter.inApp;
				if (adapter.requestMode) deps.requestMode = adapter.requestMode;
				const { defaultRequest } = adapter;
				if (defaultRequest) deps.defaultRequest = () => guard(undefined, defaultRequest);
				client = adapter.createClient
					? adapter.createClient(options, deps)
					: new Client(options, deps);
				// Revoked before start (a saved "no"): what an earlier run saved is forgotten too.
				if (consentChoice === false) client.revokeConsent();
				started.push(api as SentinelApi);
				if (adapter.install && options.captureUnhandled !== false) {
					uninstall = adapter.install(
						{
							captureUnhandled: (thrown, mechanismType, level = 'fatal') =>
								guard('', () => {
									// Already captured by a framework layer (React's root handlers, the Hono or
									// Astro middleware) that let it go on to the global handler: one event only.
									if (wasCaptured(thrown)) return '';
									const mechanism: Mechanism = { type: mechanismType, handled: false };
									return client ? client.captureError(thrown, scope, { mechanism, level }) : '';
								}),
							flush: (timeoutMs) => api.flush(timeoutMs),
							addBreadcrumb: (breadcrumb) => api.addBreadcrumb(breadcrumb),
							drainSync: (send, ignoreBackoff) =>
								guard(0, () => (client ? client.drainSync(send, ignoreBackoff) : 0)),
							restored: () => client?.restored ?? Promise.resolve(),
						},
						options,
					);
				}
				return true;
			});
		},

		capture(value, context) {
			return guard('', () => captureWith(scope, value, context));
		},

		addBreadcrumb(breadcrumb) {
			guard(undefined, () => {
				scope.addBreadcrumb(breadcrumb);
			});
		},

		setTag(key, value) {
			guard(undefined, () => {
				scope.setTag(key, value);
			});
		},

		setTags(tags) {
			guard(undefined, () => {
				scope.setTags(tags);
			});
		},

		setUser(user) {
			guard(undefined, () => {
				scope.setUser(user);
			});
		},

		setContext(name, context) {
			guard(undefined, () => {
				scope.setContext(name, context);
			});
		},

		withScope(callback) {
			const previous = scope;
			scope = previous.clone();
			try {
				return callback(scope);
			} finally {
				scope = previous;
			}
		},

		async flush(timeoutMs = DEFAULT_FLUSH_MS, options) {
			try {
				return client ? await client.flush(timeoutMs, options?.retryNow ?? true) : true;
			} catch {
				return false;
			}
		},

		async close(timeoutMs = DEFAULT_FLUSH_MS) {
			const flushed = await api.flush(timeoutMs);
			guard(undefined, () => {
				uninstall?.();
				uninstall = null;
				client?.close();
				client = null;
				const index = started.indexOf(api as SentinelApi);
				if (index !== -1) started.splice(index, 1);
				scope = new Scope(() => clock.now());
			});
			return flushed;
		},

		isEnabled() {
			return client !== null;
		},

		grantConsent() {
			guard(undefined, () => {
				consentChoice = true;
				client?.grantConsent();
			});
		},

		revokeConsent() {
			guard(undefined, () => {
				consentChoice = false;
				client?.revokeConsent();
			});
		},
	};
	return api;
}

export type { CaptureContext, Level, SentinelOptions };
