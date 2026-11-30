import type { Clock } from '../../src/transport/queue.ts';

/** A clock whose time only moves when the test says so. */
export class FakeClock implements Clock {
	time: number;
	#timers = new Map<number, { at: number; callback: () => void }>();
	#nextId = 1;

	constructor(start = Date.parse('2026-11-30T12:00:00.000Z')) {
		this.time = start;
	}

	now(): number {
		return this.time;
	}

	setTimeout(callback: () => void, ms: number, _background?: boolean): unknown {
		const id = this.#nextId++;
		this.#timers.set(id, { at: this.time + ms, callback });
		return id;
	}

	clearTimeout(handle: unknown): void {
		this.#timers.delete(handle as number);
	}

	get pendingTimers(): number {
		return this.#timers.size;
	}

	/** Moves time forward, firing due timers in order, letting promises settle in between. */
	async advance(ms: number): Promise<void> {
		const target = this.time + ms;
		for (;;) {
			await settle();
			const due = [...this.#timers.entries()]
				.filter(([, timer]) => timer.at <= target)
				.sort((a, b) => a[1].at - b[1].at)[0];
			if (!due) break;
			this.#timers.delete(due[0]);
			this.time = Math.max(this.time, due[1].at);
			due[1].callback();
		}
		this.time = target;
		await settle();
	}
}

/** Lets pending promise callbacks run. */
export async function settle(): Promise<void> {
	for (let i = 0; i < 20; i++) await Promise.resolve();
}

export interface RecordedRequest {
	url: string;
	init: RequestInit;
	body: string;
}

/** A fetch that records requests and answers from a script (default 200). */
export function fakeFetch(answers: Array<Response | Error | (() => Response)> = []) {
	const requests: RecordedRequest[] = [];
	const fetch = async (url: string, init: RequestInit): Promise<Response> => {
		requests.push({ url, init, body: String(init.body) });
		const next = answers.shift();
		if (next instanceof Error) throw next;
		if (typeof next === 'function') return next();
		return next ?? new Response('{"id":"x"}', { status: 200 });
	};
	return { fetch, requests };
}

/** The event payload (third line) of an envelope. */
export function eventOf(body: string): Record<string, unknown> {
	const lines = body.split('\n');
	return JSON.parse(lines[2] ?? '{}');
}
