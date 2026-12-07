import type { ExceptionValue, Mechanism } from '../model/event.ts';
import { type FilenameNormalizer, type InAppRule, isInApp, parseStack } from '../stack/parse.ts';

/** How many `cause` levels follow the captured error (R3). */
export const MAX_CAUSES = 5;
/** Sentinel truncates exception values at 8000 characters. */
const MAX_VALUE = 8000;

interface ErrorLike {
	name?: unknown;
	message?: unknown;
	stack?: unknown;
	cause?: unknown;
}

function isErrorLike(value: unknown): value is ErrorLike {
	if (value instanceof Error) return true;
	return (
		typeof value === 'object' &&
		value !== null &&
		typeof (value as ErrorLike).message === 'string' &&
		typeof (value as ErrorLike).stack === 'string'
	);
}

function truncate(text: string): string {
	return text.length > MAX_VALUE ? `${text.slice(0, MAX_VALUE - 1)}…` : text;
}

/** A readable text for anything thrown that is not an Error (R4). Never throws. */
export function describeValue(value: unknown): string {
	if (typeof value === 'string') return truncate(value);
	if (value === undefined) return 'undefined';
	if (value === null) return 'null';
	if (typeof value === 'object') {
		try {
			const json = JSON.stringify(value);
			if (json !== undefined) return truncate(json);
		} catch {
			// circular or throwing toJSON: fall through
		}
	}
	try {
		return truncate(String(value));
	} catch {
		return 'Unknown value';
	}
}

function errorType(error: ErrorLike): string {
	const name = typeof error.name === 'string' && error.name ? error.name : 'Error';
	if (name !== 'Error') return name;
	const ctor = (error as { constructor?: { name?: unknown } }).constructor?.name;
	return typeof ctor === 'string' && ctor && ctor !== 'Object' ? ctor : 'Error';
}

function toValue(thrown: unknown, normalize: FilenameNormalizer, inApp: InAppRule): ExceptionValue {
	if (!isErrorLike(thrown)) return { type: 'Error', value: describeValue(thrown) };
	const value: ExceptionValue = {
		type: errorType(thrown),
		value: truncate(typeof thrown.message === 'string' ? thrown.message : describeValue(thrown)),
	};
	const frames = parseStack(
		typeof thrown.stack === 'string' ? thrown.stack : undefined,
		normalize,
		inApp,
	);
	if (frames.length > 0) value.stacktrace = { frames };
	return value;
}

/**
 * The captured value and its `cause` chain as exception values: the captured
 * error first (Sentinel titles and groups by `values[0]`), then up to 5
 * causes. Cycles stop the chain. Never throws.
 */
export function toExceptionValues(
	thrown: unknown,
	mechanism: Mechanism,
	normalize: FilenameNormalizer,
	inApp: InAppRule = isInApp,
): ExceptionValue[] {
	const values: ExceptionValue[] = [];
	const seen = new Set<unknown>();
	let current: unknown = thrown;
	while (values.length <= MAX_CAUSES) {
		values.push(toValue(current, normalize, inApp));
		if (current !== null && typeof current === 'object') seen.add(current);
		const cause = isErrorLike(current) ? current.cause : undefined;
		if (cause === undefined || seen.has(cause)) break;
		current = cause;
	}
	const first = values[0];
	if (first) first.mechanism = mechanism;
	return values;
}
