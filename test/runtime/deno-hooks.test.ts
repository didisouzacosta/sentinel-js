import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RuntimeHooks } from '../../src/core/sentinel.ts';
import {
	type DenoLike,
	denoClock,
	denoPathNormalizer,
	EXIT_FLUSH_MS,
	installDenoHooks,
	valueFromMessage,
} from '../../src/runtime/deno.ts';
import { settle } from '../support/fakes.ts';

/** R10, the logic of the Deno hooks, on Node's own EventTarget. The real runtime is in deno.test.ts. */

class ExitCalled extends Error {}

function setup(flushResult: Promise<boolean> = Promise.resolve(true)) {
	const target = new EventTarget();
	const captured: Array<{ thrown: unknown; mechanism: string; level: string | undefined }> = [];
	const flushes: number[] = [];
	const exits: number[] = [];
	const hooks: RuntimeHooks = {
		captureUnhandled: (thrown, mechanism, level) => {
			captured.push({ thrown, mechanism, level });
			return 'id';
		},
		flush: (ms) => {
			flushes.push(ms);
			return flushResult;
		},
		addBreadcrumb: () => {},
		drainSync: () => 0,
		restored: () => Promise.resolve(),
	};
	const deno: DenoLike = {
		version: { deno: '2.9.8' },
		build: { os: 'linux' },
		exit: (code) => {
			exits.push(code);
			throw new ExitCalled();
		},
	};
	const uninstall = installDenoHooks(target, deno, hooks);
	return { target, captured, flushes, exits, uninstall };
}

function errorEvent(error: unknown): Event {
	const event = new Event('error', { cancelable: true });
	Object.defineProperty(event, 'error', { value: error });
	return event;
}

function rejectionEvent(reason: unknown): Event {
	const event = new Event('unhandledrejection', { cancelable: true });
	Object.defineProperty(event, 'reason', { value: reason });
	return event;
}

/** Lets the hooks' microtask and the flush's `finally` run; Deno.exit is a throwing fake here. */
async function drain(): Promise<void> {
	const swallow = (reason: unknown) => {
		if (!(reason instanceof ExitCalled)) throw reason;
	};
	process.on('unhandledRejection', swallow);
	try {
		await settle();
		await new Promise((resolve) => setTimeout(resolve, 0));
	} finally {
		process.off('unhandledRejection', swallow);
	}
}

afterEach(() => {
	vi.restoreAllMocks();
});

describe('Deno hooks', () => {
	it('captures an uncaught error as fatal, stops Deno exiting, prints it, flushes, then exits 1', async () => {
		const print = vi.spyOn(console, 'error').mockImplementation(() => {});
		const { target, captured, flushes, exits } = setup();
		const error = new Error('boom');
		const event = errorEvent(error);
		target.dispatchEvent(event);
		expect(event.defaultPrevented).toBe(true);
		await drain();
		expect(captured).toEqual([{ thrown: error, mechanism: 'onerror', level: undefined }]);
		expect(print).toHaveBeenCalledWith('error: Uncaught', error);
		expect(flushes).toEqual([EXIT_FLUSH_MS]);
		expect(exits).toEqual([1]);
	});

	it('captures an unhandled rejection (and a top-level throw) with Deno wording', async () => {
		const print = vi.spyOn(console, 'error').mockImplementation(() => {});
		const { target, captured, exits } = setup();
		target.dispatchEvent(rejectionEvent('just a string'));
		await drain();
		expect(captured).toEqual([
			{ thrown: 'just a string', mechanism: 'onunhandledrejection', level: undefined },
		]);
		expect(print).toHaveBeenCalledWith('error: Uncaught (in promise)', 'just a string');
		expect(exits).toEqual([1]);
	});

	it('exits only after the flush settles, even when it fails', async () => {
		vi.spyOn(console, 'error').mockImplementation(() => {});
		let finish: (value: boolean) => void = () => {};
		const { target, exits } = setup(
			new Promise<boolean>((resolve) => {
				finish = resolve;
			}),
		);
		target.dispatchEvent(errorEvent(new Error('x')));
		await drain();
		expect(exits).toEqual([]);
		finish(false);
		await drain();
		expect(exits).toEqual([1]);
	});

	it('lets the app keep running when its own listener (registered later) calls preventDefault', async () => {
		const print = vi.spyOn(console, 'error').mockImplementation(() => {});
		const { target, captured, flushes, exits } = setup();
		target.addEventListener('error', (event) => event.preventDefault());
		target.dispatchEvent(errorEvent(new Error('handled by app')));
		await drain();
		expect(captured.map((c) => c.level)).toEqual(['error']);
		expect(print).not.toHaveBeenCalled();
		expect(flushes).toEqual([]);
		expect(exits).toEqual([]);
	});

	it('lets the app keep running when its listener ran first and prevented the exit', async () => {
		const target = new EventTarget();
		target.addEventListener('unhandledrejection', (event) => event.preventDefault());
		const captured: Array<string | undefined> = [];
		const exits: number[] = [];
		installDenoHooks(
			target,
			{
				version: { deno: '2' },
				build: { os: 'linux' },
				exit: (code) => {
					exits.push(code);
					throw new ExitCalled();
				},
			},
			{
				captureUnhandled: (_thrown, _mechanism, level) => {
					captured.push(level);
					return 'id';
				},
				flush: () => Promise.resolve(true),
				addBreadcrumb: () => {},
				drainSync: () => 0,
				restored: () => Promise.resolve(),
			},
		);
		target.dispatchEvent(rejectionEvent(new Error('app handles it')));
		await drain();
		expect(captured).toEqual(['error']);
		expect(exits).toEqual([]);
	});

	it('captures a second error during the exit flush without exiting twice', async () => {
		vi.spyOn(console, 'error').mockImplementation(() => {});
		let finish: (value: boolean) => void = () => {};
		const { target, captured, exits } = setup(
			new Promise<boolean>((resolve) => {
				finish = resolve;
			}),
		);
		target.dispatchEvent(errorEvent(new Error('first')));
		await drain();
		const second = errorEvent(new Error('second'));
		target.dispatchEvent(second);
		expect(second.defaultPrevented).toBe(true);
		finish(true);
		await drain();
		expect(captured.map((c) => (c.thrown as Error).message)).toEqual(['first', 'second']);
		expect(exits).toEqual([1]);
	});

	it('flushes once when the event loop runs out of work, keeping it alive for that flush', async () => {
		const { target, flushes } = setup();
		const first = new Event('beforeunload', { cancelable: true });
		target.dispatchEvent(first);
		expect(first.defaultPrevented).toBe(true);
		const second = new Event('beforeunload', { cancelable: true });
		target.dispatchEvent(second);
		expect(second.defaultPrevented).toBe(false);
		expect(flushes).toEqual([EXIT_FLUSH_MS]);
	});

	it('starts the exit only once for two errors in the same tick', async () => {
		const print = vi.spyOn(console, 'error').mockImplementation(() => {});
		const { target, captured, flushes, exits } = setup();
		target.dispatchEvent(rejectionEvent(new Error('one')));
		target.dispatchEvent(rejectionEvent(new Error('two')));
		await drain();
		expect(captured.map((c) => (c.thrown as Error).message)).toEqual(['one', 'two']);
		expect(print).toHaveBeenCalledOnce();
		expect(flushes).toEqual([EXIT_FLUSH_MS]);
		expect(exits).toEqual([1]);
	});

	it('uses the message of an error event that has no error value', async () => {
		vi.spyOn(console, 'error').mockImplementation(() => {});
		const { target, captured } = setup();
		const event = new Event('error', { cancelable: true });
		Object.defineProperty(event, 'message', { value: 'Script error' });
		target.dispatchEvent(event);
		await drain();
		expect(captured[0]?.thrown).toBe('Script error');
	});

	it('in a Web Worker, flushes then throws the error again instead of exiting', async () => {
		vi.useFakeTimers();
		try {
			const target = new EventTarget();
			const flushes: number[] = [];
			const exits: number[] = [];
			installDenoHooks(
				target,
				{
					version: { deno: '2' },
					build: { os: 'linux' },
					exit: (code) => {
						exits.push(code);
						throw new ExitCalled();
					},
				},
				{
					captureUnhandled: () => 'id',
					flush: (ms) => {
						flushes.push(ms);
						return Promise.resolve(true);
					},
					addBreadcrumb: () => {},
					drainSync: () => 0,
					restored: () => Promise.resolve(),
				},
				true,
			);
			const error = new Error('worker crash');
			target.dispatchEvent(errorEvent(error));
			await settle();
			expect(flushes).toEqual([EXIT_FLUSH_MS]);
			expect(exits).toEqual([]);
			expect(() => vi.runAllTimers()).toThrow(error);
			// The listeners are gone: the rethrown error goes to the runtime (and the parent).
			const again = errorEvent(error);
			target.dispatchEvent(again);
			expect(again.defaultPrevented).toBe(false);
		} finally {
			vi.useRealTimers();
		}
	});

	it('removes its listeners on close', async () => {
		const { target, captured, uninstall } = setup();
		uninstall();
		const event = errorEvent(new Error('after close'));
		target.dispatchEvent(event);
		await drain();
		expect(event.defaultPrevented).toBe(false);
		expect(captured).toEqual([]);
	});
});

describe('denoPathNormalizer', () => {
	it.each([
		['file:///srv/app/main.ts', '/srv/app/lib/db.ts', 'lib/db.ts'],
		['file:///srv/app/main.ts', '/srv/app/main.ts', 'main.ts'],
		['file:///srv/app/main.ts', '/Users/ana/other/x.ts', '~/other/x.ts'],
		['file:///srv/app/main.ts', '/srv/application/x.ts', '/srv/application/x.ts'],
		['file:///C:/app/main.ts', 'C:/app/src/a.ts', 'src/a.ts'],
		['file:///C:/app/main.ts', 'C:\\app\\src\\a.ts', 'src/a.ts'],
		['file:///c:/app/main.ts', 'C:/App/src/a.ts', 'src/a.ts'],
		['file:///Users/ana/proj/main.ts', '/Users/ana/proj/lib.ts', 'lib.ts'],
		['file:///main.ts', '/Users/alice/proj/lib.ts', '~/proj/lib.ts'],
		['file:///main.ts', '/srv/app/x.ts', 'srv/app/x.ts'],
		['file:///home/main.ts', '/home/bob/x.ts', '~/x.ts'],
		['file:///srv/my%20app/main.ts', '/srv/my app/a.ts', 'a.ts'],
		['https://example.com/main.ts', '/home/ana/a.ts', '~/a.ts'],
		[
			undefined,
			'https://jsr.io/@std/assert/1.0.0/mod.ts',
			'https://jsr.io/@std/assert/1.0.0/mod.ts',
		],
	])('main %s: %s → %s', (main, path, expected) => {
		expect(denoPathNormalizer(main)(path)).toBe(expected);
	});
});

describe('valueFromMessage', () => {
	it.each([
		['Uncaught undefined', undefined],
		['Uncaught Script error', 'Script error'],
		['Script error', 'Script error'],
		['', undefined],
		[undefined, undefined],
	])('%s → %s', (message, expected) => {
		expect(valueFromMessage(message)).toBe(expected);
	});
});

describe('denoClock', () => {
	it('unrefs a Timeout object (Deno 2.9+) for background timers only', () => {
		const unrefTimer = vi.fn();
		const clock = denoClock({
			version: { deno: '2' },
			build: { os: 'linux' },
			exit: () => {
				throw new ExitCalled();
			},
			unrefTimer,
		});
		const background = clock.setTimeout(() => {}, 60_000, true) as { hasRef(): boolean };
		const foreground = clock.setTimeout(() => {}, 60_000, false) as { hasRef(): boolean };
		expect(background.hasRef()).toBe(false);
		expect(foreground.hasRef()).toBe(true);
		expect(unrefTimer).not.toHaveBeenCalled();
		clock.clearTimeout(background);
		clock.clearTimeout(foreground);
	});

	it('uses Deno.unrefTimer for a numeric timer id (Deno before 2.9), background only', () => {
		const unref = vi.fn();
		const clock = denoClock({
			version: { deno: '2' },
			build: { os: 'linux' },
			exit: () => {
				throw new ExitCalled();
			},
			unrefTimer: unref,
		});
		const fakeId = 42 as unknown as ReturnType<typeof setTimeout>;
		const spy = vi.spyOn(globalThis, 'setTimeout').mockReturnValue(fakeId);
		clock.setTimeout(() => {}, 10, true);
		clock.setTimeout(() => {}, 10, false);
		spy.mockRestore();
		expect(unref).toHaveBeenCalledOnce();
		expect(unref).toHaveBeenCalledWith(42);
	});
});
