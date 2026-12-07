import type { SentinelEvent } from '../model/event.ts';

const encoder = new TextEncoder();

function isPlainObject(value: unknown): value is Record<string, unknown> {
	if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
	const proto = Object.getPrototypeOf(value);
	return proto === Object.prototype || proto === null;
}

/**
 * JSON with object keys sorted at every level, so the same event always
 * encodes to the same bytes. Values JSON cannot hold do not make it throw:
 * an object met again (a cycle or a shared reference) becomes `"[Circular]"`
 * and a BigInt becomes its decimal text. Only a throwing `toJSON` can still
 * throw.
 */
export function stableStringify(value: unknown): string {
	const seen = new WeakSet<object>();
	return JSON.stringify(value, (_key, inner: unknown) => {
		if (typeof inner === 'bigint') return inner.toString();
		if (inner === null || typeof inner !== 'object') return inner;
		if (seen.has(inner)) return '[Circular]';
		seen.add(inner);
		if (!isPlainObject(inner)) return inner;
		const sorted: Record<string, unknown> = {};
		for (const key of Object.keys(inner).sort()) sorted[key] = inner[key];
		return sorted;
	});
}

/**
 * One event as an envelope: envelope header, item header (`length` in UTF-8
 * bytes), payload, joined by `\n`. Servers send no DSN in the header (the
 * request carries the key in `X-Sentry-Auth`); browsers pass `dsn`, because a
 * request with no custom header (and `sendBeacon`) can carry it only there.
 */
export function encodeEnvelope(event: SentinelEvent, sentAt: Date, dsn?: string): string {
	return envelopeFromPayload(event, stableStringify(event), sentAt, dsn);
}

/** Builds the envelope around a payload already encoded with `stableStringify` (done once, at capture). */
export function envelopeFromPayload(
	event: SentinelEvent,
	payload: string,
	sentAt: Date,
	dsn?: string,
): string {
	const header = stableStringify({
		...(dsn ? { dsn } : {}),
		event_id: event.event_id,
		sdk: event.sdk,
		sent_at: sentAt.toISOString(),
	});
	const itemHeader = stableStringify({ length: encoder.encode(payload).length, type: 'event' });
	return `${header}\n${itemHeader}\n${payload}`;
}
