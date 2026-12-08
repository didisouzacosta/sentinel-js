import { REQUEST_TIMEOUT_MS, type SendResult } from './transport.ts';

export const INITIAL_BACKOFF_MS = 30_000;
export const MAX_BACKOFF_MS = 60 * 60_000;
export const DEFAULT_MAX_QUEUE = 30;
/**
 * A send still unsettled after this long is given up and its item put back
 * (R7). On Workers, a fetch left pending when its request's `waitUntil` ends
 * never settles, and neither does its own timeout, so without this the queue
 * would stall for the rest of the isolate's life. Checked on every enqueue and
 * flush, not with a timer: timers die with the request too. The server
 * deduplicates by `event_id`, so a send that did arrive is harmless to repeat.
 */
export const STALE_SEND_MS = REQUEST_TIMEOUT_MS + 5_000;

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
	/**
	 * Called after the items not yet delivered change (added, delivered,
	 * dropped, cleared), synchronously: React Native writes `snapshot()` to
	 * the app's storage so a crash does not lose them.
	 */
	onChange?: () => void;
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
	readonly #onChange: (() => void) | undefined;
	/** Waiting items, oldest first. The one being sent is in `#inFlight`, not here. */
	#items: T[] = [];
	#inFlight: T | null = null;
	/** The `#generation` the item in flight was taken in: after `clear`, it is no longer anyone's. */
	#inFlightGeneration = 0;
	#generation = 0;
	#sending: Promise<void> | null = null;
	/** Identifies the current drain loop; an abandoned loop sees a newer value and stops touching state. */
	#drainToken = 0;
	#sendingSince = 0;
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
		this.#onChange = options.onChange;
	}

	/** Items not yet delivered, oldest first, the one being sent included (it may still fail). */
	snapshot(): T[] {
		return this.#inFlight === null || this.#inFlightGeneration !== this.#generation
			? [...this.#items]
			: [this.#inFlight, ...this.#items];
	}

	#changed(): void {
		try {
			this.#onChange?.();
		} catch {
			// persistence must never break delivery
		}
	}

	/** How many items the queue keeps (`maxQueue`). */
	get capacity(): number {
		return this.#maxQueue;
	}

	/** Items not yet delivered, including the one being sent. */
	get size(): number {
		return this.#items.length + (this.#inFlight === null ? 0 : 1);
	}

	enqueue(item: T): void {
		this.#items.push(item);
		this.#trim();
		this.#changed();
		this.#pump(false);
	}

	/**
	 * Puts items saved by an earlier run in front of what is waiting (they
	 * are older), keeping at most `maxQueue`.
	 */
	restore(items: T[]): void {
		if (items.length === 0) return;
		this.#items = [...items, ...this.#items];
		this.#trim();
		this.#changed();
		this.#pump(false);
	}

	/** Keeps at most `maxQueue` waiting items, dropping the oldest (never the one in flight). */
	#trim(): boolean {
		let trimmed = false;
		while (this.#items.length > this.#maxQueue) {
			const dropped = this.#items.shift();
			trimmed = true;
			if (dropped !== undefined) this.#onDrop?.(dropped, 'queue_full');
		}
		return trimmed;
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
		this.#recoverStale();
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

	/**
	 * Hands each waiting item, oldest first, to `trySend`, which must answer
	 * at once (the browser, as the page hides or closes). Items it takes leave
	 * the queue; items it refuses (too big, over the browser's quota) stay, in
	 * order, and the rest are still tried. Nothing goes during a rate limit.
	 * `ignoreBackoff` (the page is closing, there is no later) also sends
	 * during a network backoff. The item in flight is left to its own
	 * (`keepalive`) request. Returns how many were taken.
	 */
	drainSync(trySend: (item: T) => boolean, ignoreBackoff = true): number {
		if (this.#blockedFor(ignoreBackoff) > 0) return 0;
		const waiting = this.#items;
		this.#items = [];
		const kept: T[] = [];
		for (const item of waiting) {
			let accepted = false;
			try {
				accepted = trySend(item);
			} catch {
				accepted = false;
			}
			if (!accepted) kept.push(item);
		}
		// Anything enqueued while sending goes after what stayed.
		this.#items = [...kept, ...this.#items];
		const trimmed = this.#trim();
		const taken = waiting.length - kept.length;
		if (taken > 0 || trimmed) this.#changed();
		if (taken > 0) this.#notifyIdle();
		return taken;
	}

	/** Drops everything and stops retrying (used by `Sentinel.close`). A send in flight is not retried. */
	clear(): void {
		const had = this.size > 0;
		this.#items = [];
		this.#generation++;
		if (this.#timer !== null) this.#clock.clearTimeout(this.#timer);
		this.#timer = null;
		if (had) this.#changed();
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

	/** Gives up a send stuck past `STALE_SEND_MS`: its item goes back in front, its loop is ignored from now on. */
	#recoverStale(): void {
		if (this.#sending === null || this.#clock.now() - this.#sendingSince <= STALE_SEND_MS) return;
		this.#drainToken++;
		// An item taken before a clear() (revoked consent) stays dropped.
		if (this.#inFlight !== null && this.#inFlightGeneration === this.#generation) {
			this.#items.unshift(this.#inFlight);
			if (this.#trim()) this.#changed();
		}
		this.#inFlight = null;
		this.#sending = null;
	}

	#pump(ignoreBackoff: boolean): void {
		this.#recoverStale();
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
		const token = this.#drainToken;
		this.#sending = this.#drain(ignoreBackoff, token).finally(() => {
			if (token !== this.#drainToken) return; // abandoned as stale: a newer loop owns the state
			this.#sending = null;
			if (this.#items.length > 0) {
				const next = this.#blockedFor(false);
				if (next > 0) this.#schedule(next);
				else this.#pump(false);
			}
			this.#notifyIdle();
		});
	}

	async #drain(ignoreBackoff: boolean, token: number): Promise<void> {
		let first = true;
		while (this.#items.length > 0 && token === this.#drainToken) {
			if (this.#blockedFor(first && ignoreBackoff) > 0) return;
			first = false;
			const item = this.#items.shift() as T;
			const generation = this.#generation;
			this.#inFlight = item;
			this.#inFlightGeneration = generation;
			this.#sendingSince = this.#clock.now();
			let result: SendResult;
			try {
				result = await this.#send(item);
			} catch {
				result = { kind: 'retryLater' };
			}
			if (token !== this.#drainToken) return; // given up as stale; the item was already put back
			this.#inFlight = null;
			const requeue = () => {
				if (generation !== this.#generation) {
					this.#changed(); // cleared while it was being sent: it stays dropped
					return;
				}
				this.#items.unshift(item);
				if (this.#trim()) this.#changed();
			};
			switch (result.kind) {
				case 'accepted':
					this.#backoffMs = 0;
					this.#backoffUntil = 0;
					this.#changed();
					break;
				case 'rejected':
					this.#onDrop?.(item, 'rejected');
					this.#changed();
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
