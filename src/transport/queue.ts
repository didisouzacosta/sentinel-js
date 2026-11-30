import type { SendResult } from './transport.ts';

export const INITIAL_BACKOFF_MS = 30_000;
export const MAX_BACKOFF_MS = 60 * 60_000;
export const DEFAULT_MAX_QUEUE = 30;

/** Time and timers, injectable so tests never wait in real time. */
export interface Clock {
	now(): number;
	/** `background`: the timer must not keep a Node process alive (retries do; flush deadlines must not). */
	setTimeout(callback: () => void, ms: number, background?: boolean): unknown;
	clearTimeout(handle: unknown): void;
}

export const systemClock: Clock = {
	now: () => Date.now(),
	setTimeout: (callback, ms, background = false) => {
		const handle = globalThis.setTimeout(callback, ms) as unknown;
		if (background) (handle as { unref?: () => void } | undefined)?.unref?.();
		return handle;
	},
	clearTimeout: (handle) => globalThis.clearTimeout(handle as Parameters<typeof clearTimeout>[0]),
};

export interface DeliveryQueueOptions<T> {
	send: (item: T) => Promise<SendResult>;
	clock?: Clock;
	maxQueue?: number;
	/** Called for items dropped without being delivered (full queue or 4xx). */
	onDrop?: (item: T, reason: 'queue_full' | 'rejected') => void;
}

/**
 * In-memory delivery with retries (R7, R8). One send at a time, oldest first.
 * The rate limit (429) and the network backoff (5xx, network errors: 30 s,
 * doubling up to 1 h, never shorter than `Retry-After`) are tracked apart.
 * When full, the oldest item is dropped. Nothing is written to disk.
 */
export class DeliveryQueue<T> {
	readonly #send: (item: T) => Promise<SendResult>;
	readonly #clock: Clock;
	readonly #maxQueue: number;
	readonly #onDrop: ((item: T, reason: 'queue_full' | 'rejected') => void) | undefined;
	/** Waiting items, oldest first. The one being sent is in `#inFlight`, not here. */
	#items: T[] = [];
	#inFlight: T | null = null;
	#generation = 0;
	#sending: Promise<void> | null = null;
	#rateLimitedUntil = 0;
	#backoffUntil = 0;
	#backoffMs = 0;
	#timer: unknown = null;
	/** Flush waiters. `stopWhenBlocked`: settle with `false` as soon as the queue can only wait (Workers). */
	#waiters: Array<{ settle: (value: boolean) => void; stopWhenBlocked: boolean }> = [];

	constructor(options: DeliveryQueueOptions<T>) {
		this.#send = options.send;
		this.#clock = options.clock ?? systemClock;
		const max = Number(options.maxQueue ?? DEFAULT_MAX_QUEUE);
		this.#maxQueue = Number.isFinite(max) && max >= 1 ? Math.floor(max) : DEFAULT_MAX_QUEUE;
		this.#onDrop = options.onDrop;
	}

	/** Items not yet delivered, including the one being sent. */
	get size(): number {
		return this.#items.length + (this.#inFlight === null ? 0 : 1);
	}

	enqueue(item: T): void {
		this.#items.push(item);
		this.#trim();
		this.#pump(false);
	}

	/** Keeps at most `maxQueue` waiting items, dropping the oldest (never the one in flight). */
	#trim(): void {
		while (this.#items.length > this.#maxQueue) {
			const dropped = this.#items.shift();
			if (dropped !== undefined) this.#onDrop?.(dropped, 'queue_full');
		}
	}

	/**
	 * Resolves `true` once the queue is empty, `false` if `timeoutMs` passes
	 * first.
	 *
	 * `retryNow` (default): tries right away even during a network backoff,
	 * because the caller is about to stop; never before a rate limit ends.
	 * `retryNow: false` (Workers, at the end of each request): sends only what
	 * may be sent now, and settles `false` as soon as the queue can only wait.
	 * So an outage is not retried once per incoming request, and `waitUntil`
	 * is not held for nothing.
	 */
	flush(timeoutMs: number, retryNow = true): Promise<boolean> {
		if (this.#items.length === 0 && this.#sending === null) return Promise.resolve(true);
		if (!retryNow && this.#sending === null && this.#blockedFor(false) > 0)
			return Promise.resolve(false);
		return new Promise<boolean>((resolve) => {
			let settled = false;
			const waiter = {
				stopWhenBlocked: !retryNow,
				settle: (value: boolean) => {
					if (settled) return;
					settled = true;
					this.#clock.clearTimeout(timer);
					this.#waiters = this.#waiters.filter((other) => other !== waiter);
					resolve(value);
				},
			};
			// Not a background timer: a flush must settle by its deadline even if nothing else is pending.
			const timer = this.#clock.setTimeout(
				() => waiter.settle(false),
				Math.max(0, timeoutMs),
				false,
			);
			this.#waiters.push(waiter);
			this.#pump(retryNow);
		});
	}

	/** Drops everything and stops retrying (used by `Sentinel.close`). A send in flight is not retried. */
	clear(): void {
		this.#items = [];
		this.#generation++;
		if (this.#timer !== null) this.#clock.clearTimeout(this.#timer);
		this.#timer = null;
		this.#notifyIdle();
	}

	#blockedFor(ignoreBackoff: boolean): number {
		const now = this.#clock.now();
		const until = ignoreBackoff
			? this.#rateLimitedUntil
			: Math.max(this.#rateLimitedUntil, this.#backoffUntil);
		return Math.max(0, until - now);
	}

	#schedule(ms: number): void {
		if (this.#timer !== null) this.#clock.clearTimeout(this.#timer);
		this.#timer = this.#clock.setTimeout(
			() => {
				this.#timer = null;
				this.#pump(false);
			},
			ms,
			true,
		);
	}

	#notifyIdle(): void {
		if (this.#sending !== null) return;
		if (this.#items.length === 0) {
			for (const waiter of [...this.#waiters]) waiter.settle(true);
			return;
		}
		if (this.#blockedFor(false) > 0) {
			for (const waiter of this.#waiters.filter((w) => w.stopWhenBlocked)) waiter.settle(false);
		}
	}

	#pump(ignoreBackoff: boolean): void {
		if (this.#sending !== null || this.#items.length === 0) {
			this.#notifyIdle();
			return;
		}
		const wait = this.#blockedFor(ignoreBackoff);
		if (wait > 0) {
			this.#schedule(this.#blockedFor(false) || wait);
			this.#notifyIdle();
			return;
		}
		this.#sending = this.#drain(ignoreBackoff).finally(() => {
			this.#sending = null;
			if (this.#items.length > 0) {
				const next = this.#blockedFor(false);
				if (next > 0) this.#schedule(next);
				else this.#pump(false);
			}
			this.#notifyIdle();
		});
	}

	async #drain(ignoreBackoff: boolean): Promise<void> {
		let first = true;
		while (this.#items.length > 0) {
			if (this.#blockedFor(first && ignoreBackoff) > 0) return;
			first = false;
			const item = this.#items.shift() as T;
			const generation = this.#generation;
			this.#inFlight = item;
			let result: SendResult;
			try {
				result = await this.#send(item);
			} catch {
				result = { kind: 'retryLater' };
			} finally {
				this.#inFlight = null;
			}
			const requeue = () => {
				if (generation !== this.#generation) return; // cleared while it was being sent
				this.#items.unshift(item);
				this.#trim();
			};
			switch (result.kind) {
				case 'accepted':
					this.#backoffMs = 0;
					this.#backoffUntil = 0;
					break;
				case 'rejected':
					this.#onDrop?.(item, 'rejected');
					break;
				case 'rateLimited':
					requeue();
					this.#rateLimitedUntil = this.#clock.now() + result.retryAfterMs;
					return;
				case 'retryLater': {
					requeue();
					this.#backoffMs =
						this.#backoffMs === 0
							? INITIAL_BACKOFF_MS
							: Math.min(this.#backoffMs * 2, MAX_BACKOFF_MS);
					const wait = Math.max(this.#backoffMs, result.retryAfterMs ?? 0);
					this.#backoffUntil = this.#clock.now() + wait;
					return;
				}
			}
		}
	}
}
