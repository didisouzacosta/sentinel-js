import { describe, expect, it } from 'vitest';
import { DeliveryQueue } from '../../src/transport/queue.ts';
import type { SendResult } from '../../src/transport/transport.ts';
import { FakeClock, settle } from '../support/fakes.ts';

function queueWith(results: SendResult[]) {
	const clock = new FakeClock();
	const sent: string[] = [];
	const queue = new DeliveryQueue<string>({
		clock,
		send: async (item) => {
			sent.push(item);
			return results.shift() ?? { kind: 'accepted' };
		},
	});
	return { clock, queue, sent };
}

describe('DeliveryQueue.drainSync (pagehide)', () => {
	it('hands waiting items to the beacon during a network backoff, oldest first', async () => {
		const { queue, sent } = queueWith([{ kind: 'retryLater' }]);
		queue.enqueue('a'); // fails: backoff, put back
		await settle();
		queue.enqueue('b');
		const beacon: string[] = [];
		expect(queue.drainSync((item) => beacon.push(item) > 0)).toBe(2);
		expect(beacon).toEqual(['a', 'b']);
		expect(sent).toEqual(['a']);
		expect(queue.size).toBe(0);
		expect(await queue.flush(10)).toBe(true);
	});

	it('stops at the first refusal and keeps the rest', async () => {
		const { queue } = queueWith([{ kind: 'retryLater' }]);
		queue.enqueue('a');
		await settle();
		queue.enqueue('b');
		queue.enqueue('c');
		const beacon: string[] = [];
		expect(queue.drainSync((item) => item !== 'b' && beacon.push(item) > 0)).toBe(1);
		expect(beacon).toEqual(['a']);
		expect(queue.size).toBe(2);
	});

	it('sends nothing during a rate limit', async () => {
		const { queue } = queueWith([{ kind: 'rateLimited', retryAfterMs: 60_000 }]);
		queue.enqueue('a');
		await settle();
		expect(queue.drainSync(() => true)).toBe(0);
		expect(queue.size).toBe(1);
	});

	it('treats a throwing beacon as a refusal', async () => {
		const { queue } = queueWith([{ kind: 'retryLater' }]);
		queue.enqueue('a');
		await settle();
		expect(
			queue.drainSync(() => {
				throw new Error('quota');
			}),
		).toBe(0);
		expect(queue.size).toBe(1);
	});

	it('leaves the item in flight to its own request', async () => {
		const clock = new FakeClock();
		let release: (r: SendResult) => void = () => {};
		const queue = new DeliveryQueue<string>({
			clock,
			send: () => new Promise((resolve) => (release = resolve)),
		});
		queue.enqueue('in-flight');
		queue.enqueue('waiting');
		await settle();
		const beacon: string[] = [];
		expect(queue.drainSync((item) => beacon.push(item) > 0)).toBe(1);
		expect(beacon).toEqual(['waiting']);
		release({ kind: 'accepted' });
		await settle();
		expect(queue.size).toBe(0);
	});
});
