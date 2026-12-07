import type { Level, Mechanism, SentinelEvent } from '../model/event.ts';
import type { FetchLike } from '../transport/transport.ts';
import type { RequestInput } from './privacy.ts';
import type { Primitive } from './scope.ts';

export interface SentinelOptions {
	/** `https://<key>@<host>/<project id>`. Missing or invalid: the SDK stays off. */
	dsn: string | undefined;
	/** Default `production`. */
	environment?: string;
	release?: string;
	/** Not sent unless set: a host name can identify a machine (D7). */
	serverName?: string;
	/** Runs last; return `null` to drop the event. If it throws, the event is dropped. */
	beforeSend?: (event: SentinelEvent) => SentinelEvent | null | undefined;
	/** Capture errors nobody caught (runtime hooks). Default `true`. */
	captureUnhandled?: boolean;
	/** Events kept in memory while they wait to be sent. Default 30. */
	maxQueue?: number;
	/**
	 * `required`: nothing is sent until `Sentinel.grantConsent()`; up to 10
	 * events wait in memory meanwhile. `notRequired`: send right away. The
	 * default depends on the entry: `notRequired` on servers and in the
	 * browser, `required` in React Native (W6).
	 */
	consent?: 'required' | 'notRequired';
	/** Injected in tests; default `globalThis.fetch`. */
	fetch?: FetchLike;
}

/** Per-call context, merged over the shared scope for this one event. */
export interface CaptureContext {
	level?: Level;
	tags?: Record<string, Primitive | undefined>;
	user?: { id: string | number } | null;
	request?: RequestInput;
	contexts?: Record<string, Record<string, unknown>>;
	fingerprint?: string[];
	/** Set by the runtime hooks: `handled: false` for errors nobody caught. */
	mechanism?: Mechanism;
}

export interface MessageInput {
	message: string;
	level?: Level;
}

const MESSAGE_KEYS = new Set(['message', 'level']);

/** `capture({ message, level })` sends a message; anything else is captured as an error. */
export function isMessageInput(value: unknown): value is MessageInput {
	if (value === null || typeof value !== 'object' || value instanceof Error) return false;
	if (Object.getPrototypeOf(value) !== Object.prototype) return false;
	const keys = Object.keys(value);
	return (
		typeof (value as MessageInput).message === 'string' &&
		keys.every((key) => MESSAGE_KEYS.has(key))
	);
}
