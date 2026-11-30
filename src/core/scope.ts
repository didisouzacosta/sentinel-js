import type { Breadcrumb, Level, User } from '../model/event.ts';

export const MAX_TAGS = 50;
export const MAX_TAG_KEY = 32;
export const MAX_TAG_VALUE = 200;
export const MAX_BREADCRUMBS = 50;
const MAX_TEXT = 1000;

export interface BreadcrumbInput {
	category?: string;
	message?: string;
	level?: Level;
	data?: Record<string, string | number | boolean | null>;
}

export type Primitive = string | number | boolean;

function text(value: unknown, max: number): string {
	const str = typeof value === 'string' ? value : String(value);
	return str.length > max ? str.slice(0, max) : str;
}

/**
 * Tags, breadcrumbs, user and contexts added to every event. Limits follow
 * SentinelKit and the server (R5): 50 tags (key ≤ 32, value ≤ 200), the last
 * 50 breadcrumbs, a user with only an id.
 */
export class Scope {
	#tags = new Map<string, string>();
	#breadcrumbs: Breadcrumb[] = [];
	#user: User | undefined;
	#contexts = new Map<string, Record<string, unknown>>();
	readonly #now: () => number;

	constructor(now: () => number = Date.now) {
		this.#now = now;
	}

	/** Sets a tag; `undefined` removes it. Keys that are empty or over 32 characters are ignored. */
	setTag(key: string, value: Primitive | undefined): this {
		if (typeof key !== 'string' || key === '' || key.length > MAX_TAG_KEY) return this;
		if (value === undefined || value === null) {
			this.#tags.delete(key);
			return this;
		}
		if (!this.#tags.has(key) && this.#tags.size >= MAX_TAGS) return this;
		this.#tags.set(key, text(value, MAX_TAG_VALUE));
		return this;
	}

	setTags(tags: Record<string, Primitive | undefined>): this {
		for (const [key, value] of Object.entries(tags)) this.setTag(key, value);
		return this;
	}

	/** Only `id` is kept, as text; anything else on the object is dropped. `null` clears it. */
	setUser(user: { id: string | number } | null | undefined): this {
		if (user === null || user === undefined) {
			this.#user = undefined;
			return this;
		}
		const id = user.id;
		if (typeof id !== 'string' && typeof id !== 'number') return this;
		const value = text(id, MAX_TAG_VALUE);
		this.#user = value === '' ? undefined : { id: value };
		return this;
	}

	setContext(name: string, context: Record<string, unknown> | null): this {
		if (typeof name !== 'string' || name === '') return this;
		if (context === null) this.#contexts.delete(name);
		else this.#contexts.set(name, { ...context });
		return this;
	}

	addBreadcrumb(input: BreadcrumbInput): this {
		const crumb: Breadcrumb = { timestamp: new Date(this.#now()).toISOString() };
		if (input.category !== undefined) crumb.category = text(input.category, MAX_TAG_VALUE);
		if (input.message !== undefined) crumb.message = text(input.message, MAX_TEXT);
		if (input.level !== undefined) crumb.level = input.level;
		if (input.data !== undefined) crumb.data = { ...input.data };
		this.#breadcrumbs.push(crumb);
		if (this.#breadcrumbs.length > MAX_BREADCRUMBS) {
			this.#breadcrumbs.splice(0, this.#breadcrumbs.length - MAX_BREADCRUMBS);
		}
		return this;
	}

	clear(): this {
		this.#tags.clear();
		this.#breadcrumbs = [];
		this.#user = undefined;
		this.#contexts.clear();
		return this;
	}

	clone(): Scope {
		const copy = new Scope(this.#now);
		for (const [key, value] of this.#tags) copy.#tags.set(key, value);
		copy.#breadcrumbs = this.#breadcrumbs.map((crumb) => ({ ...crumb }));
		copy.#user = this.#user ? { ...this.#user } : undefined;
		for (const [key, value] of this.#contexts) copy.#contexts.set(key, { ...value });
		return copy;
	}

	get tags(): Record<string, string> {
		return Object.fromEntries(this.#tags);
	}

	get breadcrumbs(): Breadcrumb[] {
		return this.#breadcrumbs.map((crumb) => ({ ...crumb }));
	}

	get user(): User | undefined {
		return this.#user ? { ...this.#user } : undefined;
	}

	get contexts(): Record<string, Record<string, unknown>> {
		return Object.fromEntries(this.#contexts);
	}
}
