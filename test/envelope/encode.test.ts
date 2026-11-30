import { describe, expect, it } from 'vitest';
import { encodeEnvelope, stableStringify } from '../../src/envelope/encode.ts';
import type { SentinelEvent } from '../../src/model/event.ts';

const event: SentinelEvent = {
	event_id: 'a'.repeat(32),
	timestamp: '2026-11-30T12:00:00.000Z',
	platform: 'node',
	level: 'error',
	sdk: { name: 'sentinel.javascript', version: '0.1.0' },
	message: { formatted: 'Pagamento recusado — cartão' },
};

describe('stableStringify', () => {
	it('sorts keys at every level and drops undefined', () => {
		expect(stableStringify({ b: 1, a: { d: [{ z: 1, y: 2 }], c: undefined } })).toBe(
			'{"a":{"d":[{"y":2,"z":1}]},"b":1}',
		);
	});
});

describe('stableStringify with values JSON cannot hold', () => {
	it('replaces cycles and turns BigInt into text', () => {
		const circular: Record<string, unknown> = { a: 1 };
		circular.self = circular;
		expect(stableStringify({ big: 10n, circular })).toBe(
			'{"big":"10","circular":{"a":1,"self":"[Circular]"}}',
		);
	});
});

describe('encodeEnvelope', () => {
	it('writes header, item header with the UTF-8 byte length, then the payload', () => {
		const body = encodeEnvelope(event, new Date('2026-11-30T12:00:01.000Z'));
		const [header, item, payload, extra] = body.split('\n');
		expect(extra).toBeUndefined();
		expect(JSON.parse(header ?? '')).toEqual({
			event_id: event.event_id,
			sdk: event.sdk,
			sent_at: '2026-11-30T12:00:01.000Z',
		});
		expect(header).not.toContain('dsn');
		const parsedItem = JSON.parse(item ?? '');
		expect(parsedItem.type).toBe('event');
		expect(parsedItem.length).toBe(new TextEncoder().encode(payload).length);
		expect(parsedItem.length).toBeGreaterThan((payload ?? '').length); // accents take 2 bytes
		expect(JSON.parse(payload ?? '')).toEqual(event);
	});

	it('encodes the same event to the same bytes', () => {
		const at = new Date('2026-11-30T12:00:01.000Z');
		expect(encodeEnvelope({ ...event }, at)).toBe(encodeEnvelope(event, at));
	});
});
