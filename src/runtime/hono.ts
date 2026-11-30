import type { SentinelOptions } from '../core/options.ts';
import { activeSentinel, markCaptured, type SentinelApi } from '../core/sentinel.ts';
import {
	type ExecutionContextLike,
	settleAfter,
	startOnce,
	Sentinel as WorkerSentinel,
} from './cloudflare.ts';

/**
 * The part of Hono's `Context` the middleware reads. Structural, so the SDK
 * does not depend on Hono: any Hono 4 `Context` satisfies it.
 */
export interface HonoContextLike {
	req: {
		url: string;
		method: string;
		raw: Request;
		header(name: string): string | undefined;
	};
	env?: unknown;
	error?: unknown;
	executionCtx?: ExecutionContextLike;
}

export interface HonoMiddlewareOptions {
	/**
	 * Starts the SDK from the request's bindings when nothing started it yet
	 * (Hono on Workers without `withSentinel`). On Node, start
	 * `@didisouzacosta/sentinel/node` yourself instead.
	 */
	start?: (env: never) => SentinelOptions;
	/** Default `x-request-id`; also read from `c.get('requestId')` (Hono's requestId middleware). */
	requestIdHeader?: string;
}

/** The middleware's shape: what `app.use` receives. */
export type SentinelMiddleware = (c: HonoContextLike, next: () => Promise<void>) => Promise<void>;

/** Hono's `HTTPException` with a status below 500 is control flow (404, 401…), not a bug. */
function isClientHttpException(error: unknown): boolean {
	if (typeof error !== 'object' || error === null || !('getResponse' in error)) return false;
	const status = (error as { status?: unknown }).status;
	return typeof status === 'number' && status < 500;
}

function read<T>(get: () => T): T | undefined {
	try {
		return get();
	} catch {
		return undefined;
	}
}

/**
 * Hono middleware (R12): Hono catches handler errors itself (`app.onError`),
 * so they never reach a Worker wrapper. After `next()`, the middleware
 * captures `c.error` with the route, method and request id as tags and the
 * request (allowlisted headers only), without changing the response. On
 * Workers, the events are sent through `executionCtx.waitUntil`.
 *
 *   app.use('*', sentinel());
 */
export function sentinel(options: HonoMiddlewareOptions = {}): SentinelMiddleware {
	const header = options.requestIdHeader ?? 'x-request-id';
	return async (c, next) => {
		// Hono turns Error throws into `c.error`; anything else (a thrown string, an
		// `onError` that throws) makes `next()` reject: capture it too, then rethrow.
		let rejected: { error: unknown } | undefined;
		try {
			await next();
		} catch (error) {
			rejected = { error };
		}
		let target: SentinelApi | null = activeSentinel();
		if (!target && options.start) {
			startOnce(options.start as (env: unknown) => SentinelOptions, c.env, WorkerSentinel);
			target = activeSentinel();
		}
		if (target) report(c, target, rejected ? rejected.error : c.error, header);
		if (rejected) throw rejected.error;
	};
}

function report(c: HonoContextLike, target: SentinelApi, error: unknown, header: string): void {
	if (error !== undefined && !isClientHttpException(error)) {
		const routePath = read(() => (c.req as { routePath?: unknown }).routePath);
		const fromVariable = read(() => (c as { get?: (key: string) => unknown }).get?.('requestId'));
		const requestId =
			typeof fromVariable === 'string' ? fromVariable : read(() => c.req.header(header));
		const tags: Record<string, string> = { method: c.req.method };
		if (typeof routePath === 'string') tags.route = routePath;
		if (requestId) tags.request_id = requestId;
		target.capture(error, {
			mechanism: { type: 'hono', handled: false },
			tags,
			request: c.req.raw,
		});
		markCaptured(error);
	}
	settleAfter(
		read(() => c.executionCtx),
		target,
	);
}
