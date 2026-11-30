/**
 * Runtime-neutral exports. Apps import a runtime entry instead:
 * `@didisouzacosta/sentinel/node` (and, in later phases, `/deno`, `/cloudflare`, `/hono`).
 */
export type { CaptureContext, MessageInput, SentinelOptions } from './core/options.ts';
export type { BreadcrumbInput, Primitive } from './core/scope.ts';
export type { RuntimeAdapter, RuntimeHooks, SentinelApi } from './core/sentinel.ts';
export type {
	Breadcrumb,
	ExceptionValue,
	Level,
	RequestInfo,
	SentinelEvent,
	StackFrame,
	User,
} from './model/event.ts';
export { SDK_NAME, SDK_VERSION } from './version.ts';
