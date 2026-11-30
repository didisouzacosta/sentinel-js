/**
 * The event shape Sentinel accepts (a subset of the Sentry event protocol).
 * Plain, immutable-by-convention objects: built once per capture, then encoded.
 */

export type Level = 'fatal' | 'error' | 'warning' | 'info' | 'debug';

export interface StackFrame {
	function?: string;
	/**
	 * Path used for grouping and display, made relative by the runtime when it
	 * can. No `abs_path`: the absolute path can carry a home directory (D7).
	 */
	filename?: string;
	lineno?: number;
	colno?: number;
	in_app?: boolean;
}

export interface Mechanism {
	type: string;
	handled: boolean;
}

export interface ExceptionValue {
	type: string;
	value: string;
	/** Frames ordered caller first, the throwing frame last (Sentry order). */
	stacktrace?: { frames: StackFrame[] };
	mechanism?: Mechanism;
}

export interface Breadcrumb {
	timestamp: string;
	category?: string;
	message?: string;
	level?: Level;
	data?: Record<string, string | number | boolean | null>;
}

/** Only an opaque id: never e-mail, name or IP (D7, D20). */
export interface User {
	id: string;
}

export interface RequestInfo {
	url?: string;
	method?: string;
	headers?: Record<string, string>;
}

export interface SdkInfo {
	name: string;
	version: string;
}

export interface SentinelEvent {
	event_id: string;
	/** ISO 8601 UTC with milliseconds: Sentinel replaces anything else by the receipt time. */
	timestamp: string;
	platform: string;
	level: Level;
	sdk: SdkInfo;
	environment?: string;
	release?: string;
	server_name?: string;
	message?: { formatted: string };
	/** The captured error first, then its causes: Sentinel titles and groups by `values[0]`. */
	exception?: { values: ExceptionValue[] };
	tags?: Record<string, string>;
	breadcrumbs?: Breadcrumb[];
	user?: User;
	contexts?: Record<string, Record<string, unknown>>;
	request?: RequestInfo;
	fingerprint?: string[];
}
