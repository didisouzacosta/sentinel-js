import { afterEach, describe, expect, it, vi } from 'vitest';
import { createSentinel, type RuntimeAdapter, type RuntimeHooks } from '../../src/core/sentinel.ts';
import { SDK_VERSION } from '../../src/version.ts';
import { eventOf, FakeClock, fakeFetch, settle } from '../support/fakes.ts';

const DSN = 'https://pubkey@sentinel.example.com/4';

function setup(
	adapterOverrides: Partial<RuntimeAdapter> = {},
	answers: Parameters<typeof fakeFetch>[0] = [],
) {
	const clock = new FakeClock();
	const { fetch, requests } = fakeFetch(answers);
	let id = 0;
	const adapter: RuntimeAdapter = {
		platform: 'node',
		contexts: () => ({ runtime: { name: 'node', version: '22.0.0' } }),
		...adapterOverrides,
	};
	const sentinel = createSentinel(adapter, {
		clock,
		fetch,
		newEventId: () => (++id).toString(16).padStart(32, '0'),
	});
	return { sentinel, clock, requests };
}

afterEach(() => {
	vi.restoreAllMocks();
});

describe('Sentinel facade', () => {
	it('stays off without a valid DSN, and capture returns ""', () => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		const { sentinel, requests } = setup();
		expect(sentinel.start({ dsn: 'nope' })).toBe(false);
		expect(sentinel.isEnabled()).toBe(false);
		expect(sentinel.capture(new Error('x'))).toBe('');
		expect(requests).toHaveLength(0);
		expect(warn).toHaveBeenCalledOnce();
	});

	it('captures an error with scope, release and environment', async () => {
		const { sentinel, requests } = setup();
		expect(sentinel.start({ dsn: DSN, release: 'api@1.4.0', environment: 'staging' })).toBe(true);
		sentinel.setTag('route', '/orders');
		sentinel.setUser({ id: 'business_123' });
		sentinel.addBreadcrumb({ category: 'db', message: 'select orders' });
		const error = new Error('Fila cheia');
		error.stack = 'Error: Fila cheia\n    at handle (/app/a.js:1:2)';
		const id = sentinel.capture(error);
		expect(id).toBe('1'.padStart(32, '0'));
		await settle();
		const event = eventOf(requests[0]?.body ?? '');
		expect(event).toMatchObject({
			event_id: id,
			timestamp: '2026-11-30T12:00:00.000Z',
			platform: 'node',
			level: 'error',
			release: 'api@1.4.0',
			environment: 'staging',
			sdk: { name: 'sentinel.javascript', version: SDK_VERSION },
			tags: { route: '/orders' },
			user: { id: 'business_123' },
			contexts: { runtime: { name: 'node', version: '22.0.0' } },
			exception: {
				values: [
					{ type: 'Error', value: 'Fila cheia', mechanism: { type: 'generic', handled: true } },
				],
			},
		});
		expect(event.breadcrumbs).toEqual([
			{ timestamp: '2026-11-30T12:00:00.000Z', category: 'db', message: 'select orders' },
		]);
		expect(event).not.toHaveProperty('server_name');
		expect(event).not.toHaveProperty('request');
	});

	it('sends messages with capture({ message, level })', async () => {
		const { sentinel, requests } = setup();
		sentinel.start({ dsn: DSN });
		sentinel.capture({ message: 'Fila cheia', level: 'warning' });
		await settle();
		const event = eventOf(requests[0]?.body ?? '');
		expect(event).toMatchObject({
			level: 'warning',
			message: { formatted: 'Fila cheia' },
			environment: 'production',
		});
		expect(event).not.toHaveProperty('exception');
	});

	it('merges a per-call context without changing the shared scope', async () => {
		const { sentinel, requests } = setup();
		sentinel.start({ dsn: DSN });
		sentinel.setTag('service', 'api');
		sentinel.capture(new Error('a'), {
			tags: { route: '/x' },
			user: { id: 7 },
			level: 'warning',
			request: {
				url: 'https://api.example.com/x?token=t',
				method: 'get',
				headers: { authorization: 'Bearer s' },
			},
			fingerprint: ['orders', 'timeout'],
		});
		sentinel.capture(new Error('b'));
		await settle();
		expect(eventOf(requests[0]?.body ?? '')).toMatchObject({
			level: 'warning',
			tags: { service: 'api', route: '/x' },
			user: { id: '7' },
			request: { url: 'https://api.example.com/x?token=%5BFiltered%5D', method: 'GET' },
			fingerprint: ['orders', 'timeout'],
		});
		expect(eventOf(requests[0]?.body ?? '').request).not.toHaveProperty('headers');
		const second = eventOf(requests[1]?.body ?? '');
		expect(second.tags).toEqual({ service: 'api' });
		expect(second).not.toHaveProperty('user');
	});

	it('withScope applies to captures inside the callback only', async () => {
		const { sentinel, requests } = setup();
		sentinel.start({ dsn: DSN });
		sentinel.withScope((scope) => {
			scope.setTag('job', 'nightly');
			sentinel.capture(new Error('in'));
		});
		sentinel.capture(new Error('out'));
		await settle();
		expect(eventOf(requests[0]?.body ?? '').tags).toEqual({ job: 'nightly' });
		expect(eventOf(requests[1]?.body ?? '')).not.toHaveProperty('tags');
	});

	it('beforeSend can change or drop events; a throwing beforeSend drops', async () => {
		vi.spyOn(console, 'warn').mockImplementation(() => {});
		const { sentinel, requests } = setup();
		let mode: 'tag' | 'drop' | 'throw' = 'tag';
		sentinel.start({
			dsn: DSN,
			beforeSend: (event) => {
				if (mode === 'drop') return null;
				if (mode === 'throw') throw new Error('bug');
				return { ...event, tags: { scrubbed: 'yes' } };
			},
		});
		expect(sentinel.capture(new Error('a'))).not.toBe('');
		mode = 'drop';
		expect(sentinel.capture(new Error('b'))).toBe('');
		mode = 'throw';
		expect(sentinel.capture(new Error('c'))).toBe('');
		await settle();
		expect(requests).toHaveLength(1);
		expect(eventOf(requests[0]?.body ?? '').tags).toEqual({ scrubbed: 'yes' });
	});

	it('flush waits for delivery; close turns the SDK off and removes hooks', async () => {
		const removed = vi.fn();
		const { sentinel, requests } = setup({ install: () => removed });
		sentinel.start({ dsn: DSN });
		sentinel.capture(new Error('a'));
		expect(await sentinel.flush(1000)).toBe(true);
		expect(requests).toHaveLength(1);
		expect(await sentinel.close()).toBe(true);
		expect(removed).toHaveBeenCalledOnce();
		expect(sentinel.isEnabled()).toBe(false);
		expect(sentinel.capture(new Error('after'))).toBe('');
	});

	it('gives the runtime hooks that capture unhandled errors as fatal', async () => {
		let hooks: RuntimeHooks | undefined;
		const { sentinel, requests } = setup({
			install: (given) => {
				hooks = given;
				return () => {};
			},
		});
		sentinel.start({ dsn: DSN });
		hooks?.captureUnhandled(new Error('crash'), 'onuncaughtexception');
		await settle();
		expect(eventOf(requests[0]?.body ?? '')).toMatchObject({
			level: 'fatal',
			exception: { values: [{ mechanism: { type: 'onuncaughtexception', handled: false } }] },
		});
	});

	it('delivers events with circular contexts, and an unencodable event never blocks the next one', async () => {
		vi.spyOn(console, 'warn').mockImplementation(() => {});
		const { sentinel, requests } = setup();
		sentinel.start({ dsn: DSN });
		const circular: Record<string, unknown> = { name: 'loop' };
		circular.self = circular;
		sentinel.capture(new Error('circular'), { contexts: { app: circular } });
		const hostile = {
			toJSON() {
				throw new Error('cannot serialize');
			},
		};
		expect(sentinel.capture(new Error('hostile'), { contexts: { app: hostile as never } })).toBe(
			'',
		);
		sentinel.capture(new Error('after'));
		expect(await sentinel.flush(1000)).toBe(true);
		expect(
			requests.map(
				(r) => (eventOf(r.body).exception as { values: Array<{ value: string }> }).values[0]?.value,
			),
		).toEqual(['circular', 'after']);
		expect(JSON.stringify(eventOf(requests[0]?.body ?? '').contexts)).toContain('[Circular]');
	});

	it('runtime hooks capture a thrown { message } object as an error, at the level they ask', async () => {
		let hooks: RuntimeHooks | undefined;
		const { sentinel, requests } = setup({
			install: (given) => {
				hooks = given;
				return () => {};
			},
		});
		sentinel.start({ dsn: DSN });
		hooks?.captureUnhandled({ message: 'api said no' }, 'onunhandledrejection', 'error');
		await settle();
		const event = eventOf(requests[0]?.body ?? '');
		expect(event.level).toBe('error');
		expect(event).not.toHaveProperty('message');
		expect(event.exception).toMatchObject({
			values: [
				{ type: 'Error', value: '{"message":"api said no"}', mechanism: { handled: false } },
			],
		});
	});

	it('does not install hooks with captureUnhandled: false', () => {
		const install = vi.fn(() => () => {});
		const { sentinel } = setup({ install });
		sentinel.start({ dsn: DSN, captureUnhandled: false });
		expect(install).not.toHaveBeenCalled();
	});

	it('never throws from public methods, even with a broken adapter', () => {
		vi.spyOn(console, 'warn').mockImplementation(() => {});
		const { sentinel } = setup({
			contexts: () => {
				throw new Error('broken');
			},
		});
		sentinel.start({ dsn: DSN });
		expect(() => sentinel.capture(new Error('x'))).not.toThrow();
		expect(() => sentinel.setTag(undefined as unknown as string, 'x')).not.toThrow();
		expect(() => sentinel.addBreadcrumb(undefined as unknown as { message: string })).not.toThrow();
	});

	it('ignores a second start', () => {
		vi.spyOn(console, 'warn').mockImplementation(() => {});
		const { sentinel } = setup();
		expect(sentinel.start({ dsn: DSN })).toBe(true);
		expect(sentinel.start({ dsn: 'https://other@h.io/9' })).toBe(true);
	});
});
