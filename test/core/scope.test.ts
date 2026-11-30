import { describe, expect, it } from 'vitest';
import { MAX_BREADCRUMBS, MAX_TAGS, Scope } from '../../src/core/scope.ts';

describe('Scope', () => {
	it('keeps at most 50 tags, ignores bad keys and truncates values', () => {
		const scope = new Scope();
		for (let i = 0; i < 60; i++) scope.setTag(`k${i}`, i);
		scope.setTag('', 'x').setTag('k'.repeat(33), 'x');
		scope.setTag('k0', 'v'.repeat(300));
		const tags = scope.tags;
		expect(Object.keys(tags)).toHaveLength(MAX_TAGS);
		expect(tags.k0).toHaveLength(200);
		expect(tags.k59).toBeUndefined();
		scope.setTag('k1', undefined);
		expect(scope.tags.k1).toBeUndefined();
	});

	it('keeps the last 50 breadcrumbs with timestamps', () => {
		let now = Date.parse('2026-11-30T12:00:00.000Z');
		const scope = new Scope(() => now++);
		for (let i = 0; i < 55; i++) scope.addBreadcrumb({ category: 'db', message: `q${i}` });
		const crumbs = scope.breadcrumbs;
		expect(crumbs).toHaveLength(MAX_BREADCRUMBS);
		expect(crumbs[0]?.message).toBe('q5');
		expect(crumbs.at(-1)).toEqual({
			timestamp: '2026-11-30T12:00:00.054Z',
			category: 'db',
			message: 'q54',
		});
	});

	it('keeps only the user id', () => {
		const scope = new Scope();
		scope.setUser({ id: 123, email: 'a@b.c', ip_address: '1.2.3.4' } as unknown as { id: number });
		expect(scope.user).toEqual({ id: '123' });
		scope.setUser(null);
		expect(scope.user).toBeUndefined();
	});

	it('clones independently', () => {
		const scope = new Scope().setTag('a', '1').setContext('app', { v: 1 });
		const copy = scope.clone().setTag('b', '2').setContext('app', { v: 2 });
		expect(scope.tags).toEqual({ a: '1' });
		expect(scope.contexts).toEqual({ app: { v: 1 } });
		expect(copy.tags).toEqual({ a: '1', b: '2' });
	});
});
