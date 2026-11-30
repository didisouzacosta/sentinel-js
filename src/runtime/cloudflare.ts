import type { SentinelOptions } from '../core/options.ts';
import { createSentinel, type RuntimeAdapter, type SentinelApi } from '../core/sentinel.ts';
import { anonymizeHome } from '../stack/parse.ts';

/** How long `waitUntil` may keep a Worker alive for its events (Workers allows 30 s after the response). */
export const WORKER_FLUSH_MS = 10_000;

/** The part of `ExecutionContext` the SDK uses. */
export interface ExecutionContextLike {
	waitUntil(promise: Promise<unknown>): void;
}

/** A Worker's exported handler; only the methods the SDK wraps are typed. */
export interface WorkerHandler<Env> {
	fetch?: (request: Request, env: Env, ctx: ExecutionContextLike) => Response | Promise<Response>;
	scheduled?: (
		controller: { cron: string; scheduledTime: number },
		env: Env,
		ctx: ExecutionContextLike,
	) => unknown;
	queue?: (batch: { queue: string }, env: Env, ctx: ExecutionContextLike) => unknown;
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

/** Starts the SDK once per isolate, from the first request's `env`. */
export function startOnce<Env>(
	source: OptionsSource<Env>,
	env: Env,
	target: SentinelApi = Sentinel,
): void {
	if (target.isEnabled()) return;
	const options = typeof source === 'function' ? source(env) : source;
	target.start(options);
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
 * Wraps a Worker's `fetch`, `scheduled` and `queue` (R11):
 * - starts the SDK from `env` on the first call;
 * - captures what the handler throws (`handled: false`) and throws it again,
 *   so the Worker's response does not change;
 * - sends this request's events through `ctx.waitUntil`.
 *
 * Errors a framework catches itself (Hono's `onError`) never reach the
 * wrapper: use the `/hono` middleware for those.
 */
export function withSentinel<Env, H extends WorkerHandler<Env>>(
	options: OptionsSource<Env>,
	handler: H,
): H & WorkerHandler<Env> {
	const wrapped: WorkerHandler<Env> = Object.create(handler);
	const { fetch, scheduled, queue } = handler;
	if (fetch) {
		wrapped.fetch = async (request, env, ctx) => {
			startOnce(options, env);
			try {
				return await fetch.call(handler, request, env, ctx);
			} catch (error) {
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
