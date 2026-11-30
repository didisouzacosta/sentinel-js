import { describe, expect, it } from 'vitest';
import { describeValue, MAX_CAUSES, toExceptionValues } from '../../src/core/exception.ts';

const handled = { type: 'generic', handled: true };
const same = (path: string) => path;

class PaymentError extends Error {
	constructor(message: string, options?: ErrorOptions) {
		super(message, options);
		this.name = 'PaymentError';
	}
}

describe('toExceptionValues', () => {
	it('puts the captured error first with its mechanism and frames', () => {
		const error = new PaymentError('Card declined');
		error.stack = 'PaymentError: Card declined\n    at pay (/app/pay.js:3:9)';
		const [first] = toExceptionValues(error, handled, same);
		expect(first).toEqual({
			type: 'PaymentError',
			value: 'Card declined',
			mechanism: handled,
			stacktrace: {
				frames: [{ function: 'pay', filename: '/app/pay.js', lineno: 3, colno: 9, in_app: true }],
			},
		});
	});

	it('follows `cause` after the captured error, without a mechanism on causes', () => {
		const root = new TypeError('bad card');
		const values = toExceptionValues(
			new PaymentError('Card declined', { cause: root }),
			handled,
			same,
		);
		expect(values.map((v) => [v.type, v.value, v.mechanism])).toEqual([
			['PaymentError', 'Card declined', handled],
			['TypeError', 'bad card', undefined],
		]);
	});

	it('stops after 5 causes and on cycles', () => {
		let error: Error = new Error('e0');
		for (let i = 1; i <= 8; i++) error = new Error(`e${i}`, { cause: error });
		expect(toExceptionValues(error, handled, same)).toHaveLength(1 + MAX_CAUSES);

		const a = new Error('a') as Error & { cause?: unknown };
		const b = new Error('b', { cause: a });
		a.cause = b;
		expect(toExceptionValues(a, handled, same).map((v) => v.value)).toEqual(['a', 'b']);
	});

	it('uses the class name when a subclass keeps name "Error"', () => {
		class QuotaExceeded extends Error {}
		expect(toExceptionValues(new QuotaExceeded('over'), handled, same)[0]?.type).toBe(
			'QuotaExceeded',
		);
	});

	it.each([
		['text', 'text'],
		[{ code: 7 }, '{"code":7}'],
		[undefined, 'undefined'],
		[null, 'null'],
		[42, '42'],
	])('turns a thrown %j into an Error value', (thrown, text) => {
		expect(toExceptionValues(thrown, handled, same)).toEqual([
			{ type: 'Error', value: text, mechanism: handled },
		]);
	});

	it('treats a non-Error cause as a plain value', () => {
		const values = toExceptionValues(new Error('outer', { cause: 'disk full' }), handled, same);
		expect(values[1]).toEqual({ type: 'Error', value: 'disk full' });
	});
});

describe('describeValue', () => {
	it('survives circular objects and throwing toString', () => {
		const circular: Record<string, unknown> = {};
		circular.self = circular;
		expect(describeValue(circular)).toBe('[object Object]');
		const hostile = {
			toJSON() {
				throw new Error('no');
			},
			toString() {
				throw new Error('no');
			},
		};
		expect(describeValue(hostile)).toBe('Unknown value');
	});

	it('truncates long text to 8000 characters', () => {
		expect(describeValue('x'.repeat(9000))).toHaveLength(8000);
	});
});
