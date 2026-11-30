import type { SentinelOptions } from '../core/options.ts';
import {
	createSentinel,
	type RuntimeAdapter,
	type SentinelApi,
	wasCaptured,
} from '../core/sentinel.ts';
import { anonymizeHome } from '../stack/parse.ts';

/** How long `waitUntil` may keep a Worker alive for its events (Workers allows 30 s after the response). */
export const WORKER_FLUSH_MS = 10_000;

/** The part of `ExecutionContext` the SDK uses. */
export interface ExecutionContextLike {
	waitUntil(promise: Promise<unknown>): void;
}

/** The Worker methods `withSentinel` wraps, as the SDK calls them. */
export interface WorkerHandler<Env> {
	fetch?(request: Request, env: Env, ctx: ExecutionContextLike): Response | Promise<Response>;
	scheduled?(
		controller: { cron: string; scheduledTime: number },
		env: Env,
		ctx: ExecutionContextLike,
	): unknown;
	queue?(batch: { queue: string }, env: Env, ctx: ExecutionContextLike): unknown;
}

/**
 * What `withSentinel` accepts. `never` parameters make any handler shape fit:
 * an `ExportedHandler<Env>` with the full `ExecutionContext`, or
 * `{ fetch: app.fetch }` from Hono (a function-valued property, which
 * TypeScript checks strictly).
 */
export interface WrappableHandler {
	fetch?(request: Request, env: never, ctx: never): Response | Promise<Response>;
	scheduled?(controller: never, env: never, ctx: never): unknown;
	queue?(batch: never, env: never, ctx: never): unknown;
}

export type OptionsSource<Env> = SentinelOptions | ((env: Env) => SentinelOptions);

/**
 * Workers (and any runtime with web APIs only): platform `javascript`, no
 * global hooks. Deployed bundle paths (`index.js`) are already relative;
 * local development can show absolute ones, so the home directory becomes `~`.
 */
export const cloudflareAdapter: RuntimeAdapter = {
	platform: 'javascript',
	contexts: () => ({ runtime: { name: 'cloudflare-workers' } }),
	normalizeFilename: anonymizeHome,
};

/** The SDK for Cloudflare Workers. Wrap the handler with `withSentinel`, or call `Sentinel.start` yourself. */
export const Sentinel: SentinelApi = createSentinel(cloudflareAdapter);

/**
 * Starts the SDK once per isolate, from the first request's `env`. Never
 * throws: if the options function throws (a missing binding), the SDK stays
 * off and the Worker keeps serving.
 */
export function startOnce<Env>(
	source: OptionsSource<Env>,
	env: Env,
	target: SentinelApi = Sentinel,
): void {
	if (target.isEnabled()) return;
	let options: SentinelOptions;
	try {
		options = typeof source === 'function' ? source(env) : source;
	} catch (error) {
		warnOnce(
			`the options function threw (${error instanceof Error ? error.message : String(error)}): the SDK stays off`,
		);
		return;
	}
	target.start(options);
}

let warned = false;
function warnOnce(message: string): void {
	if (warned) return;
	warned = true;
	try {
		console.warn(`[sentinel] ${message}`);
	} catch {
		// no console
	}
}

/** Keeps the Worker alive until this request's events are sent, without retrying an outage now (R11). */
export function settleAfter(
	ctx: ExecutionContextLike | undefined,
	target: SentinelApi = Sentinel,
): void {
	try {
		ctx?.waitUntil(target.flush(WORKER_FLUSH_MS, { retryNow: false }));
	} catch {
		// no execution context (tests, other runtimes)
	}
}

/**
 * A plain object that forwards every member of `handler` except the wrapped ones (own and inherited,
 * e.g. a class instance's methods): functions are bound to `handler`, so
 * `this` and private fields keep working; other values are read through.
 */
const WRAPPED_MEMBERS: ReadonlySet<PropertyKey> = new Set(['fetch', 'scheduled', 'queue']);

function forward(handler: object, skip: ReadonlySet<PropertyKey>): Record<PropertyKey, unknown> {
	const target: Record<PropertyKey, unknown> = {};
	const seen = new Set<PropertyKey>();
	for (
		let proto: object | null = handler;
		proto && proto !== Object.prototype;
		proto = Object.getPrototypeOf(proto)
	) {
		for (const key of Reflect.ownKeys(proto)) {
			if (key === 'constructor' || seen.has(key) || skip.has(key)) continue;
			seen.add(key);
			Object.defineProperty(target, key, {
				enumerable: true,
				configurable: true,
				get: () => {
					const value = Reflect.get(handler, key, handler);
					return typeof value === 'function' ? value.bind(handler) : value;
				},
				set: (value: unknown) => {
					Reflect.set(handler, key, value, handler);
				},
			});
		}
	}
	return target;
}

/**
 * Wraps a Worker's `fetch`, `scheduled` and `queue` (R11):
 * - starts the SDK from `env` on the first call;
 * - captures what the handler throws (`handled: false`) and throws it again,
 *   so the Worker's response does not change;
 * - sends this request's events through `ctx.waitUntil`.
 *
 * Errors a framework catches itself (Hono's `onError`) never reach the
 * wrapper: use the `/hono` middleware for those.
 */
export function withSentinel<Env, H extends WrappableHandler>(
	options: OptionsSource<Env>,
	handler: H,
): H & WorkerHandler<Env> {
	const wrapped = forward(handler, WRAPPED_MEMBERS) as WorkerHandler<Env>;
	// The handler's own parameter types are wider than the SDK needs; call it as the runtime does.
	const { fetch, scheduled, queue } = handler as WorkerHandler<Env>;
	if (fetch) {
		wrapped.fetch = async (request, env, ctx) => {
			startOnce(options, env);
			try {
				return await fetch.call(handler, request, env, ctx);
			} catch (error) {
				if (!wasCaptured(error))
					Sentinel.capture(error, {
						mechanism: { type: 'cloudflare', handled: false },
						request,
					});
				throw error;
			} finally {
				settleAfter(ctx);
			}
		};
	}
	if (scheduled) {
		wrapped.scheduled = async (controller, env, ctx) => {
			startOnce(options, env);
			try {
				return await scheduled.call(handler, controller, env, ctx);
			} catch (error) {
				if (!wasCaptured(error))
					Sentinel.capture(error, {
						mechanism: { type: 'cloudflare', handled: false },
						tags: { cron: controller.cron },
					});
				throw error;
			} finally {
				settleAfter(ctx);
			}
		};
	}
	if (queue) {
		wrapped.queue = async (batch, env, ctx) => {
			startOnce(options, env);
			try {
				return await queue.call(handler, batch, env, ctx);
			} catch (error) {
				if (!wasCaptured(error))
					Sentinel.capture(error, {
						mechanism: { type: 'cloudflare', handled: false },
						tags: { queue: batch.queue },
					});
				throw error;
			} finally {
				settleAfter(ctx);
			}
		};
	}
	return wrapped as H & WorkerHandler<Env>;
}

export type { CaptureContext, Level, SentinelApi, SentinelOptions } from '../core/sentinel.ts';
export type { SentinelEvent } from '../model/event.ts';
