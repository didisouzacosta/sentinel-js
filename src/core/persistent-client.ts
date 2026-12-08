import { Client, type ClientDeps, type QueuedEvent } from './client.ts';
import type { SentinelOptions } from './options.ts';

/**
 * Where a runtime keeps the events not yet sent between launches (React
 * Native: the app's storage). Payloads are the encoded events, oldest first.
 */
export interface EventStore {
	/** What an earlier run saved. May be asynchronous (AsyncStorage). */
	load(): Promise<string[]> | string[];
	/** Replaces what is saved. Must not throw; may write in the background. */
	save(payloads: string[]): void;
}

/** An event saved by an earlier run, or null when it no longer reads as one. */
function restoredItem(payload: unknown): QueuedEvent | null {
	if (typeof payload !== 'string') return null;
	try {
		const event = JSON.parse(payload) as QueuedEvent['event'];
		if (!event || typeof event !== 'object' || typeof event.event_id !== 'string') return null;
		return { event, payload };
	} catch {
		return null;
	}
}

/**
 * A client that saves every event not yet sent to a store on each change
 * and puts back, at start, what an earlier launch saved (R4). Only the React
 * Native entry imports it, so browsers and servers do not carry it.
 */
export class PersistentClient extends Client {
	readonly #store: EventStore;
	/** `false` until the saved events are read: saving earlier would overwrite them. */
	#ready = false;
	#closed = false;
	/** The saved events could not be read: writing would erase them, so this run saves nothing. */
	#unreadable = false;
	/** `revokeConsent` before the saved events were read: they are dropped when they arrive. */
	#revoked = false;

	constructor(options: SentinelOptions, deps: ClientDeps, store: EventStore) {
		const changed = { run: () => {} };
		super(options, { ...deps, onChange: () => changed.run() });
		this.#store = store;
		changed.run = () => this.#persist();
		const skipped = () => {
			this.#unreadable = true;
			deps.warn('could not read the saved events: this run keeps its events in memory');
		};
		let loaded: Promise<string[]> | string[];
		try {
			loaded = store.load();
		} catch {
			skipped();
			loaded = [];
		}
		// A synchronous store (a file) restores at once, so saved events go before new ones.
		if (Array.isArray(loaded)) this.#restore(loaded);
		else
			this.restored = Promise.resolve(loaded).then(
				(saved) => this.#restore(Array.isArray(saved) ? saved : []),
				() => {
					skipped();
					this.#restore([]);
				},
			);
	}

	#restore(saved: string[]): void {
		if (this.#closed) return;
		const items: QueuedEvent[] = [];
		for (const payload of saved) {
			const item = restoredItem(payload);
			if (item) items.push(item);
		}
		this.#ready = true;
		if (this.#revoked) items.length = 0;
		this.restoreUnsent(items);
		this.#persist();
	}

	#persist(): void {
		if (!this.#ready || this.#closed || this.#unreadable) return;
		try {
			this.#store.save(this.unsent().map((item) => item.payload));
		} catch {
			// a store that throws must not break capturing
		}
	}

	/** Forgets every event not yet sent, saved ones included, even before they were read. */
	override revokeConsent(): void {
		this.#revoked = true;
		super.revokeConsent();
		if (this.#closed) return;
		try {
			this.#store.save([]);
		} catch {
			// a store that throws must not break the app
		}
	}

	/** Stops the client; what was saved stays for the next launch (`close` is not a revoke). */
	override close(): void {
		this.#closed = true;
		super.close();
	}
}
