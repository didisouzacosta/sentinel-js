import type { SentinelOptions } from '../core/options.ts';
import { activeSentinel, markCaptured, type SentinelApi, wasCaptured } from '../core/sentinel.ts';
import type { BrowserOptions } from './browser.ts';
import { type ExecutionContextLike, settleAfter, WORKER_FLUSH_MS } from './cloudflare.ts';

/**
 * Options of the Astro integration: the browser SDK's options that survive
 * the trip into the page as JSON. Functions (`beforeSend`, `fetch`) cannot:
 * to use them, call `Sentinel.start` from `@didisouzacosta/sentinel/browser`
 * in a script of your own instead of adding the integration.
 */
export interface AstroIntegrationOptions {
	/** The project's public DSN. Without one, nothing is added to the pages. */
	dsn: string | undefined;
	release?: string;
	environment?: string;
	captureUnhandled?: boolean;
	maxQueue?: number;
	consent?: 'required' | 'notRequired';
	breadcrumbs?: BrowserOptions['breadcrumbs'];
}

/**
 * The part of Astro's integration API the SDK uses. Structural, so the SDK
 * does not depend on Astro: Astro 4 and later accept it in `integrations`.
 */
export interface AstroIntegrationLike {
	name: string;
	hooks: {
		'astro:config:setup': (params: {
			injectScript(stage: 'page', content: string): void;
			logger?: { info(message: string): void };
		}) => void;
	};
}

const PAGE_OPTIONS = [
	'dsn',
	'release',
	'environment',
	'captureUnhandled',
	'maxQueue',
	'consent',
	'breadcrumbs',
] as const satisfies readonly (keyof AstroIntegrationOptions)[];

/**
 * The module Astro adds to every page: it starts the browser SDK with the
 * options as JSON. Vite bundles it with the page's other scripts, so it is a
 * script of the site's own origin (no CSP hash needed). Like any module it
 * runs after the HTML is parsed: errors thrown before that are not seen.
 */
export function clientScript(options: AstroIntegrationOptions): string {
	const page: Record<string, unknown> = {};
	for (const key of PAGE_OPTIONS) {
		if (options[key] !== undefined) page[key] = options[key];
	}
	return [
		"import { Sentinel } from '@didisouzacosta/sentinel/browser';",
		`Sentinel.start(${JSON.stringify(page)});`,
	].join('\n');
}

/**
 * Astro integration (B2): adds the browser SDK to every page.
 *
 *   // astro.config.mjs
 *   import sentinel from '@didisouzacosta/sentinel/astro';
 *   export default defineConfig({ integrations: [sentinel({ dsn: PUBLIC_DSN })] });
 *
 * Server routes run in the adapter's runtime: start that runtime's SDK and
 * add `sentinelMiddleware` (see its docs).
 */
export function sentinel(
	options: AstroIntegrationOptions = { dsn: undefined },
): AstroIntegrationLike {
	for (const key of ['beforeSend', 'fetch'] as const) {
		if (typeof (options as Partial<SentinelOptions>)[key] === 'function') {
			throw new TypeError(
				`[sentinel] the Astro integration cannot send \`${key}\` to the page (functions do not survive the build). Call Sentinel.start from @didisouzacosta/sentinel/browser in a script of your own instead.`,
			);
		}
	}
	return {
		name: '@didisouzacosta/sentinel',
		hooks: {
			'astro:config:setup': ({ injectScript, logger }) => {
				if (!options.dsn) {
					logger?.info('no DSN: the pages are built without Sentinel');
					return;
				}
				injectScript('page', clientScript(options));
			},
		},
	};
}

export default sentinel;

/**
 * The part of Astro's middleware context the SDK reads. Structural: any
 * Astro 4+ `APIContext` satisfies it (`routePattern` exists since Astro 5).
 */
export interface AstroContextLike {
	request: Request;
	routePattern?: string;
	locals?: unknown;
}

export interface AstroMiddlewareOptions {
	/**
	 * The runtime's SDK: `Sentinel` from `@didisouzacosta/sentinel/cloudflare`
	 * (Cloudflare adapter) or `/node` (Node adapter). Default: the SDK that
	 * was started.
	 */
	sentinel?: SentinelApi;
	/**
	 * Starts `sentinel` on the first request when it is not running yet. On
	 * Workers, read the DSN from `env` of `cloudflare:workers` here: module
	 * scope is too early for some bindings.
	 */
	start?: () => SentinelOptions;
}

/** The middleware's shape: what `onRequest` (or `sequence`) receives. */
export type AstroMiddleware = (
	context: AstroContextLike,
	next: () => Promise<Response>,
) => Promise<Response>;

function read<T>(get: () => T): T | undefined {
	try {
		return get();
	} catch {
		return undefined;
	}
}

/**
 * Cloudflare's execution context: `locals.cfContext` since
 * `@astrojs/cloudflare` 13, `locals.runtime.ctx` before (where reading
 * `locals.runtime` on 13+ throws, hence `read`).
 */
function executionContext(locals: unknown): ExecutionContextLike | undefined {
	if (typeof locals !== 'object' || locals === null) return undefined;
	const modern = read(() => (locals as { cfContext?: ExecutionContextLike }).cfContext);
	if (modern) return modern;
	return read(() => (locals as { runtime?: { ctx?: ExecutionContextLike } }).runtime?.ctx);
}

/**
 * Astro middleware for server routes (B2): what a page, endpoint or later
 * middleware throws is captured (`handled: false`) with the route pattern
 * and method as tags, then thrown again, so Astro still answers with its
 * error page. On the Cloudflare adapter the events are sent through
 * `waitUntil`.
 *
 *   // src/middleware.ts
 *   import { sentinelMiddleware } from '@didisouzacosta/sentinel/astro';
 *   import { Sentinel } from '@didisouzacosta/sentinel/cloudflare';
 *   import { env } from 'cloudflare:workers';
 *   export const onRequest = sentinelMiddleware({
 *     sentinel: Sentinel,
 *     start: () => ({ dsn: env.SENTINEL_DSN }),
 *   });
 *
 * Errors thrown after the page started streaming (inside a component
 * rendered late) are not seen by any middleware; what such a component
 * captures itself is still sent before the Worker ends.
 */
export function sentinelMiddleware(options: AstroMiddlewareOptions = {}): AstroMiddleware {
	// One attempt per isolate: bindings do not change until the next deploy, and a
	// start that throws or is refused (no DSN) would otherwise run on every request.
	let startTried = false;
	return async (context, next) => {
		const own = options.sentinel;
		if (own && options.start && !own.isEnabled() && !startTried) {
			startTried = true;
			try {
				own.start(options.start());
			} catch (error) {
				try {
					console.warn(
						`[sentinel] the start function threw (${error instanceof Error ? error.message : String(error)}): the SDK stays off`,
					);
				} catch {
					// no console
				}
			}
		}
		const target = own?.isEnabled() ? own : activeSentinel();
		const ctx = target ? executionContext(context.locals) : undefined;
		let response: Response;
		try {
			response = await next();
		} catch (error) {
			if (target && !wasCaptured(error)) {
				const tags: Record<string, string> = { method: context.request.method };
				if (typeof context.routePattern === 'string') tags.route = context.routePattern;
				target.capture(error, {
					mechanism: { type: 'astro', handled: false },
					tags,
					request: context.request,
				});
				markCaptured(error);
			}
			if (target) settleAfter(ctx, target);
			throw error;
		}
		if (!target || !ctx) return response;
		return settleWhenSent(response, ctx, target);
	};
}

/**
 * Astro answers as soon as the page's first chunk is ready and renders the
 * rest while streaming, so a component can still capture after `next()`
 * resolved. On Workers the flush is registered with `waitUntil` right away
 * and starts when the body is done (read to the end, failed or cancelled).
 * Cookies are unaffected: Astro attaches them after the middleware chain.
 */
function settleWhenSent(
	response: Response,
	ctx: ExecutionContextLike,
	target: SentinelApi,
): Response {
	const source = response.body;
	if (!source || response.status === 101) {
		settleAfter(ctx, target);
		return response;
	}
	let finished = (): void => {};
	const ended = new Promise<void>((resolve) => {
		finished = resolve;
	});
	try {
		ctx.waitUntil(ended.then(() => target.flush(WORKER_FLUSH_MS, { retryNow: false })));
	} catch {
		return response;
	}
	const reader = source.getReader();
	const body = new ReadableStream<Uint8Array>({
		async pull(controller) {
			try {
				const { done, value } = await reader.read();
				if (done) {
					controller.close();
					finished();
				} else {
					controller.enqueue(value);
				}
			} catch (error) {
				controller.error(error);
				finished();
			}
		},
		cancel(reason) {
			finished();
			return reader.cancel(reason);
		},
	});
	return new Response(body, response);
}

export type { CaptureContext, Level, SentinelApi, SentinelOptions } from '../core/sentinel.ts';
