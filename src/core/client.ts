import type { Dsn } from '../envelope/dsn.ts';
import { envelopeFromPayload, stableStringify } from '../envelope/encode.ts';
import type { Level, Mechanism, SentinelEvent } from '../model/event.ts';
import type { FilenameNormalizer, InAppRule } from '../stack/parse.ts';
import { type Clock, DeliveryQueue } from '../transport/queue.ts';
import { type FetchLike, type RequestMode, sendEnvelope } from '../transport/transport.ts';
import { SDK_NAME, SDK_VERSION } from '../version.ts';
import { describeValue, toExceptionValues } from './exception.ts';
import type { CaptureContext, SentinelOptions } from './options.ts';
import { type RequestInput, sanitizeRequest } from './privacy.ts';
import type { Scope } from './scope.ts';

export interface QueuedEvent {
	event: SentinelEvent;
	payload: string;
}

const LEVELS = new Set<Level>(['fatal', 'error', 'warning', 'info', 'debug']);
const MAX_MESSAGE = 8000;
/** Events kept while consent is pending, as in SentinelKit. */
export const MAX_PENDING_CONSENT = 10;

export interface ClientDeps {
	dsn: Dsn;
	platform: string;
	runtimeContexts: () => Record<string, Record<string, unknown>>;
	normalizeFilename: FilenameNormalizer;
	/** Default: `isInApp` (no node_modules, runtime modules or remote imports). */
	inApp?: InAppRule;
	/** Request context for events captured without one (the browser's page). */
	defaultRequest?: () => RequestInput | undefined;
	requestMode?: RequestMode;
	/** `false`: events wait (up to 10) until `grantConsent`. */
	consented: boolean;
	fetch: FetchLike;
	clock: Clock;
	newEventId: () => string;
	warn: (message: string) => void;
	/** Called after the events not yet sent change (React Native saves them: `PersistentClient`). */
	onChange?: () => void;
}

/** Builds events from the scope and a capture, and hands them to the delivery queue. */
export class Client {
	readonly #options: SentinelOptions;
	readonly #deps: ClientDeps;
	readonly #queue: DeliveryQueue<QueuedEvent>;
	#consented: boolean;
	/** Events captured before consent, oldest first. */
	#pending: QueuedEvent[] = [];
	#pendingMax = MAX_PENDING_CONSENT;
	/** Settles once events saved by an earlier launch are queued (`PersistentClient`). */
	restored: Promise<void> = Promise.resolve();

	constructor(options: SentinelOptions, deps: ClientDeps) {
		this.#options = options;
		this.#deps = deps;
		this.#consented = deps.consented;
		const mode = deps.requestMode ?? 'auth-header';
		const queueOptions: ConstructorParameters<typeof DeliveryQueue<QueuedEvent>>[0] = {
			clock: deps.clock,
			send: ({ event, payload }) =>
				sendEnvelope(
					deps.fetch,
					deps.dsn,
					this.#envelope(event, payload),
					() => deps.clock.now(),
					mode,
				),
			onDrop: (_item, reason) =>
				deps.warn(
					reason === 'queue_full'
						? 'event queue full: dropped the oldest event'
						: 'Sentinel refused an event (4xx); check the DSN',
				),
		};
		if (options.maxQueue !== undefined) queueOptions.maxQueue = options.maxQueue;
		if (deps.onChange) queueOptions.onChange = deps.onChange;
		this.#queue = new DeliveryQueue(queueOptions);
	}

	/** Every event not yet sent, oldest first: waiting for consent, queued, in flight. */
	unsent(): QueuedEvent[] {
		return [...this.#pending, ...this.#queue.snapshot()];
	}

	/**
	 * Puts back events an earlier launch saved, ahead of the newer ones.
	 * While consent is pending they wait too, up to `maxQueue` (not 10).
	 */
	restoreUnsent(items: QueuedEvent[]): void {
		if (this.#consented) this.#queue.restore(items);
		else {
			this.#pendingMax = Math.max(MAX_PENDING_CONSENT, this.#queue.capacity);
			this.#pending = [...items, ...this.#pending].slice(-this.#pendingMax);
			this.#deps.onChange?.();
		}
	}

	/** Builds and queues an error event. Returns its id, or `''` when `beforeSend` dropped it. */
	captureError(thrown: unknown, scope: Scope, context: CaptureContext = {}): string {
		return this.#dispatch(this.buildErrorEvent(thrown, scope, context));
	}

	captureMessage(
		message: unknown,
		level: Level | undefined,
		scope: Scope,
		context: CaptureContext = {},
	): string {
		const event = this.#baseEvent(scope, context, level ?? context.level ?? 'info');
		const text = describeValue(message);
		event.message = { formatted: text.length > MAX_MESSAGE ? text.slice(0, MAX_MESSAGE) : text };
		return this.#dispatch(event);
	}

	flush(timeoutMs: number, retryNow = true): Promise<boolean> {
		return this.#queue.flush(timeoutMs, retryNow);
	}

	/** Sends what is waiting through `send(url, body)`, synchronously; see `DeliveryQueue.drainSync`. */
	drainSync(send: (url: string, body: string) => boolean, ignoreBackoff = true): number {
		return this.#queue.drainSync(
			({ event, payload }) => send(this.#deps.dsn.envelopeUrl, this.#envelope(event, payload)),
			ignoreBackoff,
		);
	}

	get consented(): boolean {
		return this.#consented;
	}

	/** Starts sending; the events that waited for consent go first. */
	grantConsent(): void {
		if (this.#consented) return;
		this.#consented = true;
		const pending = this.#pending;
		this.#pending = [];
		this.#queue.restore(pending);
	}

	/** Stops sending and forgets every event not yet sent. */
	revokeConsent(): void {
		this.#consented = false;
		this.#pending = [];
		this.#queue.clear();
		this.#deps.onChange?.();
	}

	close(): void {
		this.#pending = [];
		this.#queue.clear();
	}

	#envelope(event: SentinelEvent, payload: string): string {
		const sentAt = new Date(this.#deps.clock.now());
		return this.#deps.requestMode === 'simple'
			? envelopeFromPayload(event, payload, sentAt, this.#deps.dsn.raw)
			: envelopeFromPayload(event, payload, sentAt);
	}

	/** The error event exactly as `captureError` queues it (before `beforeSend`); used by the contract test. */
	buildErrorEvent(thrown: unknown, scope: Scope, context: CaptureContext = {}): SentinelEvent {
		const mechanism: Mechanism = context.mechanism ?? { type: 'generic', handled: true };
		const event = this.#baseEvent(scope, context, context.level ?? 'error');
		event.exception = {
			values: toExceptionValues(thrown, mechanism, this.#deps.normalizeFilename, this.#deps.inApp),
		};
		return event;
	}

	#baseEvent(scope: Scope, context: CaptureContext, level: Level): SentinelEvent {
		const merged = scope.clone();
		if (context.tags) merged.setTags(context.tags);
		if (context.user !== undefined) merged.setUser(context.user);
		for (const [name, value] of Object.entries(context.contexts ?? {}))
			merged.setContext(name, value);

		const event: SentinelEvent = {
			event_id: this.#deps.newEventId(),
			timestamp: new Date(this.#deps.clock.now()).toISOString(),
			platform: this.#deps.platform,
			level: LEVELS.has(level) ? level : 'error',
			sdk: { name: SDK_NAME, version: SDK_VERSION },
			environment: this.#options.environment || 'production',
		};
		if (this.#options.release) event.release = this.#options.release;
		if (this.#options.serverName) event.server_name = this.#options.serverName;

		const tags = merged.tags;
		if (Object.keys(tags).length > 0) event.tags = tags;
		const breadcrumbs = merged.breadcrumbs;
		if (breadcrumbs.length > 0) event.breadcrumbs = breadcrumbs;
		const user = merged.user;
		if (user) event.user = user;
		const contexts = { ...this.#deps.runtimeContexts(), ...merged.contexts };
		if (Object.keys(contexts).length > 0) event.contexts = contexts;
		const requestInput = context.request ?? this.#deps.defaultRequest?.();
		if (requestInput) {
			const request = sanitizeRequest(requestInput);
			if (Object.keys(request).length > 0) event.request = request;
		}
		if (context.fingerprint && context.fingerprint.length > 0) {
			event.fingerprint = context.fingerprint.map((part) => String(part));
		}
		return event;
	}

	#dispatch(event: SentinelEvent): string {
		let final: SentinelEvent | null | undefined = event;
		const { beforeSend } = this.#options;
		if (beforeSend) {
			try {
				final = beforeSend(event);
			} catch {
				this.#deps.warn('beforeSend threw: the event was dropped');
				return '';
			}
		}
		if (!final) return '';
		// Encoded here, once: an event that cannot be encoded is dropped now instead of
		// blocking the queue (a throwing `toJSON` is the only way left to fail).
		let payload: string;
		try {
			payload = stableStringify(final);
		} catch {
			this.#deps.warn('an event could not be encoded (a toJSON threw): it was dropped');
			return '';
		}
		const item = { event: final, payload };
		if (this.#consented) this.#queue.enqueue(item);
		else {
			this.#pending.push(item);
			if (this.#pending.length > this.#pendingMax) this.#pending.shift();
			this.#deps.onChange?.();
		}
		return final.event_id;
	}
}
