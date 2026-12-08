import { describe, expect, it } from 'vitest';
import {
	DeliveryQueue,
	INITIAL_BACKOFF_MS,
	MAX_BACKOFF_MS,
	STALE_SEND_MS,
} from '../../src/transport/queue.ts';
import type { SendResult } from '../../src/transport/transport.ts';
import { FakeClock, settle } from '../support/fakes.ts';

function scripted(results: SendResult[]) {
	const sent: string[] = [];
	const send = async (item: string): Promise<SendResult> => {
		sent.push(item);
		return results.shift() ?? { kind: 'accepted' };
	};
	return { send, sent };
}

describe('DeliveryQueue', () => {
	it('sends items in order, one at a time', async () => {
		const clock = new FakeClock();
		const { send, sent } = scripted([]);
		const queue = new DeliveryQueue({ send, clock });
		queue.enqueue('a');
		queue.enqueue('b');
		await settle();
		expect(sent).toEqual(['a', 'b']);
		expect(queue.size).toBe(0);
	});

	it('drops the oldest item when full', async () => {
		const clock = new FakeClock();
		const dropped: string[] = [];
		const { send, sent } = scripted([{ kind: 'rateLimited', retryAfterMs: 60_000 }]);
		const queue = new DeliveryQueue({
			send,
			clock,
			maxQueue: 2,
			onDrop: (item) => dropped.push(item),
		});
		queue.enqueue('a'); // sent, rate limited, kept
		await settle();
		queue.enqueue('b');
		queue.enqueue('c');
		expect(dropped).toEqual(['a']);
		await clock.advance(60_000);
		expect(sent).toEqual(['a', 'b', 'c']);
	});

	it('drops rejected items and keeps going', async () => {
		const clock = new FakeClock();
		const dropped: string[] = [];
		const { send, sent } = scripted([{ kind: 'rejected', status: 400 }]);
		const queue = new DeliveryQueue({ send, clock, onDrop: (item) => dropped.push(item) });
		queue.enqueue('bad');
		queue.enqueue('good');
		await settle();
		expect(sent).toEqual(['bad', 'good']);
		expect(dropped).toEqual(['bad']);
	});

	it('waits for Retry-After after a 429', async () => {
		const clock = new FakeClock();
		const { send, sent } = scripted([{ kind: 'rateLimited', retryAfterMs: 10_000 }]);
		const queue = new DeliveryQueue({ send, clock });
		queue.enqueue('a');
		await clock.advance(9_999);
		expect(sent).toEqual(['a']);
		await clock.advance(1);
		expect(sent).toEqual(['a', 'a']);
		expect(queue.size).toBe(0);
	});

	it('backs off 30 s, doubling up to 1 h, and resets after a success', async () => {
		const clock = new FakeClock();
		const failures: SendResult[] = Array.from(
			{ length: 9 },
			() => ({ kind: 'retryLater' }) as SendResult,
		);
		const { send, sent } = scripted(failures);
		const queue = new DeliveryQueue({ send, clock });
		queue.enqueue('a');
		await settle();
		const waits = [30, 60, 120, 240, 480, 960, 1920, 3600, 3600].map((s) => s * 1000);
		expect(waits[0]).toBe(INITIAL_BACKOFF_MS);
		expect(waits.at(-1)).toBe(MAX_BACKOFF_MS);
		for (const [i, wait] of waits.entries()) {
			await clock.advance(wait - 1);
			expect(sent).toHaveLength(i + 1);
			await clock.advance(1);
			expect(sent).toHaveLength(i + 2);
		}
		expect(queue.size).toBe(0);
		// after the success, a new failure starts again at 30 s
		const second = scripted([{ kind: 'retryLater' }]);
		const fresh = new DeliveryQueue({ send: second.send, clock });
		fresh.enqueue('b');
		await clock.advance(INITIAL_BACKOFF_MS);
		expect(second.sent).toEqual(['b', 'b']);
	});

	it('never waits less than Retry-After on a 5xx', async () => {
		const clock = new FakeClock();
		const { send, sent } = scripted([{ kind: 'retryLater', retryAfterMs: 120_000 }]);
		const queue = new DeliveryQueue({ send, clock });
		queue.enqueue('a');
		await clock.advance(119_999);
		expect(sent).toHaveLength(1);
		await clock.advance(1);
		expect(sent).toHaveLength(2);
		expect(queue.size).toBe(0);
	});

	it('flush resolves true when empty and false on timeout', async () => {
		const clock = new FakeClock();
		const { send } = scripted([{ kind: 'rateLimited', retryAfterMs: 60_000 }]);
		const queue = new DeliveryQueue({ send, clock });
		expect(await queue.flush(1000)).toBe(true);
		queue.enqueue('a');
		await settle();
		const result = queue.flush(1000);
		await clock.advance(1000);
		expect(await result).toBe(false);
	});

	it('flush retries right away during a network backoff', async () => {
		const clock = new FakeClock();
		const { send, sent } = scripted([{ kind: 'retryLater' }]);
		const queue = new DeliveryQueue({ send, clock });
		queue.enqueue('a');
		await settle();
		expect(sent).toHaveLength(1);
		const result = queue.flush(2000);
		await settle();
		expect(sent).toHaveLength(2);
		expect(await result).toBe(true);
	});

	it('never drops the item being sent when the queue overflows during the send', async () => {
		const clock = new FakeClock();
		const dropped: string[] = [];
		const sent: string[] = [];
		let release: () => void = () => {};
		const queue = new DeliveryQueue<string>({
			clock,
			maxQueue: 1,
			onDrop: (item) => dropped.push(item),
			send: (item) => {
				sent.push(item);
				if (item !== 'a') return Promise.resolve({ kind: 'accepted' });
				return new Promise((resolve) => {
					release = () => resolve({ kind: 'accepted' });
				});
			},
		});
		queue.enqueue('a'); // in flight
		await settle();
		queue.enqueue('b');
		queue.enqueue('c'); // waiting room is 1: b is the oldest waiting item, so b is dropped
		expect(dropped).toEqual(['b']);
		release();
		await settle();
		expect(sent).toEqual(['a', 'c']);
		expect(queue.size).toBe(0);
	});

	it('puts a failed in-flight item back in front, then trims the oldest', async () => {
		const clock = new FakeClock();
		const dropped: string[] = [];
		const sent: string[] = [];
		let release: () => void = () => {};
		const queue = new DeliveryQueue<string>({
			clock,
			maxQueue: 2,
			onDrop: (item) => dropped.push(item),
			send: (item) => {
				sent.push(item);
				if (sent.length > 1) return Promise.resolve({ kind: 'accepted' });
				return new Promise((resolve) => {
					release = () => resolve({ kind: 'retryLater' });
				});
			},
		});
		queue.enqueue('a');
		await settle();
		queue.enqueue('b');
		queue.enqueue('c');
		release(); // a fails: back in front of b, c → over the limit, a (oldest) is dropped
		await settle();
		expect(dropped).toEqual(['a']);
		await clock.advance(INITIAL_BACKOFF_MS);
		expect(sent).toEqual(['a', 'b', 'c']);
	});

	it('does not put back an item that was in flight when the queue was cleared', async () => {
		const clock = new FakeClock();
		const sent: string[] = [];
		let release: () => void = () => {};
		const queue = new DeliveryQueue<string>({
			clock,
			send: (item) => {
				sent.push(item);
				return new Promise((resolve) => {
					release = () => resolve({ kind: 'retryLater' });
				});
			},
		});
		queue.enqueue('a');
		await settle();
		queue.clear();
		release();
		await clock.advance(INITIAL_BACKOFF_MS * 2);
		expect(sent).toEqual(['a']);
		expect(queue.size).toBe(0);
	});

	it('falls back to the default size for an invalid maxQueue', async () => {
		const clock = new FakeClock();
		const dropped: string[] = [];
		const { send } = scripted([{ kind: 'rateLimited', retryAfterMs: 60_000 }]);
		const queue = new DeliveryQueue({
			send,
			clock,
			maxQueue: Number.NaN,
			onDrop: (item) => dropped.push(item),
		});
		for (let i = 0; i < 40; i++) queue.enqueue(`e${i}`);
		await settle();
		expect(queue.size).toBe(30); // the default bound, not unbounded
		expect(dropped).toHaveLength(10);
	});

	describe('flush with retryNow: false (Workers)', () => {
		it('settles false at once when the queue can only wait', async () => {
			const clock = new FakeClock();
			const { send, sent } = scripted([{ kind: 'retryLater' }]);
			const queue = new DeliveryQueue({ send, clock });
			queue.enqueue('a');
			await settle();
			expect(await queue.flush(10_000, false)).toBe(false);
			expect(sent).toHaveLength(1); // no extra attempt
		});

		it('waits for a send in flight, then settles false if it failed', async () => {
			const clock = new FakeClock();
			let release: (r: SendResult) => void = () => {};
			const queue = new DeliveryQueue<string>({
				clock,
				send: () =>
					new Promise((resolve) => {
						release = resolve;
					}),
			});
			queue.enqueue('a');
			await settle();
			const result = queue.flush(10_000, false);
			release({ kind: 'retryLater' });
			expect(await result).toBe(false);
		});

		it('leaves retryNow waiters waiting while retryNow:false ones settle', async () => {
			const clock = new FakeClock();
			const { send, sent } = scripted([{ kind: 'rateLimited', retryAfterMs: 5_000 }]);
			const queue = new DeliveryQueue({ send, clock });
			queue.enqueue('a');
			await settle();
			let eager: boolean | undefined;
			void queue.flush(60_000, true).then((value) => {
				eager = value;
			});
			expect(await queue.flush(60_000, false)).toBe(false);
			expect(eager).toBeUndefined();
			await clock.advance(5_000); // rate limit over: the retryNow waiter gets its delivery
			expect(eager).toBe(true);
			expect(sent).toEqual(['a', 'a']);
		});

		it('sends what may be sent now and settles true when done', async () => {
			const clock = new FakeClock();
			const { send, sent } = scripted([]);
			const queue = new DeliveryQueue({ send, clock });
			queue.enqueue('a');
			queue.enqueue('b');
			expect(await queue.flush(10_000, false)).toBe(true);
			expect(sent).toEqual(['a', 'b']);
		});
	});

	describe('a send that never settles (Workers request ended)', () => {
		it('is given up after STALE_SEND_MS and its item is sent again', async () => {
			const clock = new FakeClock();
			const sent: string[] = [];
			const queue = new DeliveryQueue<string>({
				clock,
				send: (item) => {
					sent.push(item);
					// the first send hangs forever, like a fetch whose request context was dropped
					return sent.length === 1 ? new Promise(() => {}) : Promise.resolve({ kind: 'accepted' });
				},
			});
			queue.enqueue('a');
			await settle();
			queue.enqueue('b');
			const stuck = queue.flush(1_000, false);
			await clock.advance(1_000);
			expect(await stuck).toBe(false); // still stuck, not stale yet
			clock.time += STALE_SEND_MS + 1; // no timer can fire on Workers: only time passes
			expect(await queue.flush(10_000, false)).toBe(true);
			expect(sent).toEqual(['a', 'a', 'b']);
			expect(queue.size).toBe(0);
		});
	});

	it('ignores a given-up send that resolves late', async () => {
		const clock = new FakeClock();
		const sent: string[] = [];
		let lateRelease: (r: SendResult) => void = () => {};
		const queue = new DeliveryQueue<string>({
			clock,
			send: (item) => {
				sent.push(item);
				if (sent.length === 1) {
					return new Promise((resolve) => {
						lateRelease = resolve;
					});
				}
				return Promise.resolve({ kind: 'accepted' });
			},
		});
		queue.enqueue('a');
		await settle();
		clock.time += STALE_SEND_MS + 1;
		expect(await queue.flush(10_000, false)).toBe(true); // recovered: 'a' sent again
		lateRelease({ kind: 'rateLimited', retryAfterMs: 60_000 }); // the old loop answers now
		await settle();
		queue.enqueue('b');
		expect(await queue.flush(10_000, false)).toBe(true); // not rate limited, not re-queued
		expect(sent).toEqual(['a', 'a', 'b']);
		expect(queue.size).toBe(0);
	});

	it('treats a throwing send as a retry', async () => {
		const clock = new FakeClock();
		let calls = 0;
		const queue = new DeliveryQueue<string>({
			clock,
			send: async () => {
				calls++;
				if (calls === 1) throw new Error('boom');
				return { kind: 'accepted' };
			},
		});
		queue.enqueue('a');
		await clock.advance(INITIAL_BACKOFF_MS);
		expect(calls).toBe(2);
		expect(queue.size).toBe(0);
	});

	it('reports every change of what is not yet delivered, with the item in flight in the snapshot', async () => {
		const clock = new FakeClock();
		const { send } = scripted([{ kind: 'retryLater' }, { kind: 'rejected', status: 400 }]);
		const snapshots: string[][] = [];
		const queue: DeliveryQueue<string> = new DeliveryQueue({
			send,
			clock,
			onChange: () => snapshots.push(queue.snapshot()),
		});
		queue.enqueue('a'); // retryLater: stays
		await settle();
		expect(queue.snapshot()).toEqual(['a']);
		queue.restore(['old']); // older items go first
		expect(queue.snapshot()).toEqual(['old', 'a']);
		await clock.advance(INITIAL_BACKOFF_MS);
		// `old` rejected (dropped), then `a` accepted.
		expect(queue.snapshot()).toEqual([]);
		expect(snapshots).toEqual([['a'], ['old', 'a'], ['a'], []]);
		queue.clear(); // nothing left: no change to report
		expect(snapshots).toHaveLength(4);
	});
});
