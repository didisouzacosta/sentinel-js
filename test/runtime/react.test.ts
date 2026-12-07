import { type ReactNode, version as reactVersion } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createSentinel, markCaptured, type SentinelApi } from '../../src/core/sentinel.ts';
import { type BrowserLike, createBrowserAdapter } from '../../src/runtime/browser.ts';
import {
	cleanComponentStack,
	ErrorBoundary,
	type ErrorBoundaryFallbackProps,
	type ErrorBoundaryProps,
	MAX_COMPONENT_STACK,
	rootErrorHandlers,
} from '../../src/runtime/react.ts';
import { eventOf, fakeFetch, settle } from '../support/fakes.ts';

/** B3: React's root error handlers and the error boundary. */

const DSN = 'https://reactkey@sentinel.example.com/9';
const STACK =
	'\n    at Price (https://shop.example.com/assets/index-a1b2.js?v=3:1:2345)\n    at Cart';

type Started = { sentinel: SentinelApi; window: EventTarget & BrowserLike; requests: string[] };

const running: SentinelApi[] = [];

/** The browser SDK over a fake window, sending to a fake fetch. */
function startBrowser(): Started {
	const window = Object.assign(new EventTarget(), {
		location: { href: 'https://shop.example.com/cart', origin: 'https://shop.example.com' },
	}) as EventTarget & BrowserLike;
	const { fetch, requests } = fakeFetch();
	const sentinel = createSentinel(
		createBrowserAdapter(() => window),
		{ fetch },
	);
	sentinel.start({
		dsn: DSN,
		release: 'shop@2.0.0',
		breadcrumbs: { navigation: false, fetch: false },
	});
	running.push(sentinel);
	return {
		sentinel,
		window,
		get requests() {
			return requests.map((r) => r.body);
		},
	};
}

function exceptions(event: Record<string, unknown> | undefined): Array<Record<string, unknown>> {
	return (
		(event?.exception as { values?: Array<Record<string, unknown>> } | undefined)?.values ?? []
	);
}

async function sentEvents(started: Started): Promise<Array<Record<string, unknown>>> {
	await started.sentinel.flush(1000);
	await settle();
	return started.requests.map(eventOf);
}

let reportError: ReturnType<typeof vi.fn>;
let consoleError: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
	reportError = vi.fn();
	vi.stubGlobal('reportError', reportError);
	consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(async () => {
	for (const sentinel of running.splice(0)) await sentinel.close(0);
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

describe('component stack', () => {
	it('drops the query and fragment of script URLs but keeps line and column', () => {
		expect(cleanComponentStack(STACK)).toBe(
			'    at Price (https://shop.example.com/assets/index-a1b2.js:1:2345)\n    at Cart',
		);
		expect(
			cleanComponentStack('Price@http://localhost:5173/src/Price.tsx?t=17#x:12:3\nCart@'),
		).toBe('Price@http://localhost:5173/src/Price.tsx:12:3\nCart@');
	});

	it('is cut on very deep trees, and missing when React gave none', () => {
		const deep = '\n    at Row'.repeat(5000);
		const cleaned = cleanComponentStack(deep) ?? '';
		expect(cleaned.length).toBeLessThanOrEqual(MAX_COMPONENT_STACK + 10);
		expect(cleaned.endsWith('…')).toBe(true);
		expect(cleanComponentStack(undefined)).toBeUndefined();
		expect(cleanComponentStack(null)).toBeUndefined();
		expect(cleanComponentStack('\n')).toBeUndefined();
	});
});

describe('root error handlers (React 19)', () => {
	it('captures an uncaught error as unhandled, with the component stack, then reports it like React', async () => {
		const started = startBrowser();
		const error = new TypeError('price is undefined');
		rootErrorHandlers().onUncaughtError(error, { componentStack: STACK });
		const [event] = await sentEvents(started);
		expect(event).toMatchObject({
			level: 'error',
			release: 'shop@2.0.0',
			contexts: {
				react: {
					version: reactVersion,
					componentStack: expect.stringContaining('index-a1b2.js:1:2345'),
				},
			},
		});
		expect(JSON.stringify(event)).not.toContain('v=3');
		const exception = exceptions(event)[0];
		expect(exception).toMatchObject({
			type: 'TypeError',
			mechanism: { type: 'react.uncaught', handled: false },
		});
		// What React does by default: reportError (the page's error event).
		expect(reportError).toHaveBeenCalledWith(error);
	});

	it('sends one event when reportError brings the same error to the page handler', async () => {
		const started = startBrowser();
		const error = new Error('render failed');
		reportError.mockImplementation((reported: unknown) => {
			started.window.dispatchEvent(
				Object.assign(new Event('error'), { error: reported, message: 'x' }),
			);
		});
		rootErrorHandlers().onUncaughtError(error, { componentStack: STACK });
		expect(await sentEvents(started)).toHaveLength(1);
	});

	it('captures an error a boundary caught as handled, and logs it like React', async () => {
		const started = startBrowser();
		const error = new Error('widget crashed');
		rootErrorHandlers().onCaughtError(error, { componentStack: STACK, errorBoundary: {} });
		const [event] = await sentEvents(started);
		expect(exceptions(event)[0]).toMatchObject({
			mechanism: { type: 'react.caught', handled: true },
		});
		expect(consoleError).toHaveBeenCalledWith(error);
		expect(reportError).not.toHaveBeenCalled();
	});

	it('leaves errors caught by a Sentinel boundary to the boundary', async () => {
		const started = startBrowser();
		const boundary = new ErrorBoundary({});
		rootErrorHandlers().onCaughtError(new Error('x'), {
			componentStack: STACK,
			errorBoundary: boundary,
		});
		expect(await sentEvents(started)).toHaveLength(0);
		expect(consoleError).toHaveBeenCalledTimes(1);
	});

	it('captures a recoverable error as a warning', async () => {
		const started = startBrowser();
		const error = new Error('Hydration failed', { cause: new Error('text mismatch') });
		rootErrorHandlers().onRecoverableError(error, { componentStack: STACK });
		const [event] = await sentEvents(started);
		expect(event?.level).toBe('warning');
		const values = exceptions(event);
		expect(values.map((value) => value.value)).toEqual(['Hydration failed', 'text mismatch']);
		expect(reportError).toHaveBeenCalledWith(error);
	});

	it('runs a callback in place of the default, with the event id; a throwing callback is contained', async () => {
		const started = startBrowser();
		const seen: string[] = [];
		const handlers = rootErrorHandlers({
			onUncaughtError: (_error, info, eventId) =>
				seen.push(`${eventId.length}:${info.componentStack}`),
			onCaughtError: () => {
				throw new Error('app callback broke');
			},
		});
		handlers.onUncaughtError(new Error('a'), { componentStack: 'at A' });
		expect(() => handlers.onCaughtError(new Error('b'), {})).not.toThrow();
		expect(seen).toEqual(['32:at A']);
		expect(reportError).not.toHaveBeenCalled();
		expect(consoleError).not.toHaveBeenCalled();
		expect(await sentEvents(started)).toHaveLength(2);
	});

	it('captures an error object once, whichever handler sees it again', async () => {
		const started = startBrowser();
		const error = new Error('same');
		const handlers = rootErrorHandlers();
		handlers.onCaughtError(error, {});
		handlers.onUncaughtError(error, {});
		expect(await sentEvents(started)).toHaveLength(1);
	});

	it('sends a cached error again when it is thrown after the task that captured it', async () => {
		const started = startBrowser();
		const error = new Error('cached by a data library');
		const handlers = rootErrorHandlers();
		handlers.onCaughtError(error, {});
		await new Promise((resolve) => setTimeout(resolve, 5));
		handlers.onCaughtError(error, {});
		const events = await sentEvents(started);
		expect(events).toHaveLength(2);
		expect(events[0]?.event_id).not.toBe(events[1]?.event_id);
	});

	it('leaves an error it could not send to the page handler', async () => {
		const started = startBrowser();
		const error = new Error('own sdk off');
		reportError.mockImplementation((reported: unknown) => {
			started.window.dispatchEvent(
				Object.assign(new Event('error'), { error: reported, message: 'x' }),
			);
		});
		const off = { capture: () => '' } as unknown as SentinelApi;
		rootErrorHandlers({ sentinel: off }).onUncaughtError(error, {});
		expect(await sentEvents(started)).toHaveLength(1);
	});

	it('skips an error another layer already captured', async () => {
		const started = startBrowser();
		const error = new Error('captured upstream');
		markCaptured(error);
		rootErrorHandlers().onUncaughtError(error, {});
		expect(await sentEvents(started)).toHaveLength(0);
		expect(reportError).toHaveBeenCalledWith(error);
	});

	it('still does what React does when the SDK was never started', () => {
		const error = new Error('no sdk');
		rootErrorHandlers().onUncaughtError(error, {});
		rootErrorHandlers().onCaughtError(error, {});
		expect(reportError).toHaveBeenCalledWith(error);
		expect(consoleError).toHaveBeenCalledWith(error);
	});

	it('logs to the console where there is no reportError (React Native)', () => {
		vi.stubGlobal('reportError', undefined);
		const error = new Error('native');
		rootErrorHandlers().onRecoverableError(error, {});
		expect(consoleError).toHaveBeenCalledWith(error);
	});

	it('captures with the SDK it was given', () => {
		const capture = vi.fn(() => 'given-id');
		const handlers = rootErrorHandlers({ sentinel: { capture } as unknown as SentinelApi });
		handlers.onUncaughtError(new Error('own'), {});
		expect(capture).toHaveBeenCalledTimes(1);
	});
});

/** The boundary without a renderer: React's lifecycle called by hand (React DOM runs it in the e2e). */
function boundary(props: ErrorBoundaryProps) {
	const instance = new ErrorBoundary(props);
	const setState = vi.fn((update: object) => {
		instance.state = { ...instance.state, ...update };
	});
	instance.setState = setState as never;
	return { instance, setState };
}

function fail(instance: ErrorBoundary, error: unknown, componentStack = STACK): void {
	instance.state = { ...instance.state, ...ErrorBoundary.getDerivedStateFromError(error) };
	instance.componentDidCatch(error, { componentStack });
}

describe('ErrorBoundary', () => {
	it('renders its children until something throws', () => {
		const { instance } = boundary({ children: 'cart' });
		expect(instance.render()).toBe('cart');
	});

	it('captures what it catches, with its tags and the component stack, and shows the fallback', async () => {
		const started = startBrowser();
		const onError = vi.fn();
		const { instance } = boundary({
			children: 'cart',
			fallback: 'oops',
			tags: { area: 'cart' },
			onError,
		});
		const error = new RangeError('quantity out of range');
		fail(instance, error);
		expect(instance.render()).toBe('oops');
		const [event] = await sentEvents(started);
		expect(event).toMatchObject({
			tags: { area: 'cart' },
			contexts: { react: { componentStack: expect.stringContaining('at Cart') } },
		});
		expect(exceptions(event)[0]).toMatchObject({
			type: 'RangeError',
			mechanism: { type: 'react.errorboundary', handled: true },
		});
		expect(instance.state.eventId).toHaveLength(32);
		expect(onError).toHaveBeenCalledWith(
			error,
			expect.stringContaining('index-a1b2.js:1:2345'),
			instance.state.eventId,
		);
	});

	it('gives a fallback function the error, the event id and a reset', () => {
		startBrowser();
		const onReset = vi.fn();
		const fallback = vi.fn(
			(props: ErrorBoundaryFallbackProps) =>
				({ eventId: props.eventId, resetError: props.resetError }) as unknown as ReactNode,
		);
		const { instance } = boundary({ children: 'cart', fallback, onReset });
		const error = new Error('x');
		fail(instance, error);
		const rendered = instance.render() as unknown as { eventId: string; resetError: () => void };
		expect(fallback.mock.calls[0]?.[0]).toMatchObject({ error, eventId: instance.state.eventId });
		expect(rendered.eventId).toHaveLength(32);
		rendered.resetError();
		expect(onReset).toHaveBeenCalledWith(error);
		expect(instance.render()).toBe('cart');
	});

	it('renders nothing without a fallback', () => {
		const { instance } = boundary({ children: 'cart' });
		fail(instance, new Error('x'));
		expect(instance.render()).toBeNull();
	});

	it('shows the event id the root handler already sent, without a second event', async () => {
		const started = startBrowser();
		const error = new Error('seen twice');
		rootErrorHandlers().onCaughtError(error, { componentStack: STACK, errorBoundary: {} });
		const { instance } = boundary({ fallback: 'oops' });
		fail(instance, error);
		const events = await sentEvents(started);
		expect(events).toHaveLength(1);
		expect(instance.state.eventId).toBe(events[0]?.event_id);
	});

	it('keeps working when the SDK is off or onError throws', () => {
		const { instance, setState } = boundary({
			fallback: 'oops',
			onError: () => {
				throw new Error('app');
			},
		});
		expect(() => fail(instance, new Error('x'))).not.toThrow();
		expect(setState).not.toHaveBeenCalled();
		expect(instance.render()).toBe('oops');
	});
});
