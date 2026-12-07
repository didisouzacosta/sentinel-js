// @ts-types="npm:@types/react@^19"
import { Component, type ErrorInfo, type ReactNode, version as reactVersion } from 'react';
import type { CaptureContext } from '../core/options.ts';
import type { Primitive } from '../core/scope.ts';
import {
	activeSentinel,
	forgetCaptured,
	markCaptured,
	type SentinelApi,
	wasCaptured,
} from '../core/sentinel.ts';

/**
 * React integration (B3). The SDK itself is started by the runtime's entry
 * (`Sentinel.start` from `@didisouzacosta/sentinel/browser`); this entry adds
 * what only React knows: the component stack, and the errors React catches
 * itself (error boundaries), which never reach the page's error handlers.
 */

/** What React passes along with an error. */
export interface ReactErrorInfo {
	componentStack?: string | null | undefined;
	/** React 19, `onCaughtError`: the boundary that caught it. */
	errorBoundary?: unknown;
}

/** A component stack is kept up to this many characters. */
export const MAX_COMPONENT_STACK = 8 * 1024;

/**
 * The component stack as sent: script URLs lose their query and fragment
 * (the line and column stay), like the frames of a stack trace, and a very
 * deep tree is cut at `MAX_COMPONENT_STACK`.
 */
export function cleanComponentStack(stack: unknown): string | undefined {
	if (typeof stack !== 'string') return undefined;
	const cleaned = stack
		.replace(/(https?:\/\/[^\s?#)]+)[?#][^\s)]*?((?::\d+){0,2})(?=[\s)]|$)/g, '$1$2')
		.replace(/^\n+|\s+$/g, '');
	if (!cleaned) return undefined;
	return cleaned.length > MAX_COMPONENT_STACK
		? `${cleaned.slice(0, MAX_COMPONENT_STACK)}\n    …`
		: cleaned;
}

/** Event ids of errors captured here: a boundary shows the id the root handler already sent. */
const eventIds = new WeakMap<object, string>();

/**
 * Forgets a capture once the current task ends. React calls the root handler
 * and the boundary in the same commit, and `reportError` dispatches the page's
 * error event synchronously, so the duplicates all happen before; a cached
 * error thrown again after a retry (React Query, `use()`) is a new occurrence.
 */
function forgetLater(error: object): void {
	const schedule = (globalThis as { setTimeout?: (run: () => void, ms: number) => unknown })
		.setTimeout;
	if (typeof schedule !== 'function') return;
	schedule(() => {
		eventIds.delete(error);
		forgetCaptured(error);
	}, 0);
}

/**
 * Captures `error` once: the same error object seen again in the same task
 * (by the root handler and a boundary, or by the page's error handler after
 * `reportError`) is not sent twice; a framework layer's capture is respected.
 * Returns the event id, or `''` when it was not sent.
 */
function captureOnce(
	target: SentinelApi,
	error: unknown,
	info: ReactErrorInfo | undefined,
	context: CaptureContext,
): string {
	const trackable = typeof error === 'object' && error !== null;
	if (trackable) {
		const known = eventIds.get(error);
		if (known !== undefined) return known;
	}
	if (wasCaptured(error)) return '';
	const react: Record<string, unknown> = { version: reactVersion };
	const componentStack = cleanComponentStack(info?.componentStack);
	if (componentStack) react.componentStack = componentStack;
	const eventId = target.capture(error, {
		...context,
		contexts: { ...context.contexts, react },
	});
	// Nothing went out (SDK off, or beforeSend dropped it): the page's error handler may still try.
	if (!eventId || !trackable) return eventId;
	markCaptured(error);
	eventIds.set(error, eventId);
	forgetLater(error);
	return eventId;
}

function attempt(run: () => void): void {
	try {
		run();
	} catch {
		// a callback of the app, or the console, must not break React's error handling
	}
}

/** What React does by default with an uncaught or recoverable error. */
function reportGlobally(error: unknown): void {
	const report = (globalThis as { reportError?: (error: unknown) => void }).reportError;
	attempt(() => {
		// The page's error event follows: the browser SDK skips it (already captured).
		if (typeof report === 'function') report(error);
		else console.error(error);
	});
}

export type RootErrorCallback = (
	error: unknown,
	errorInfo: ReactErrorInfo,
	eventId: string,
) => void;

export interface RootErrorHandlerOptions {
	/** The SDK to capture with. Default: the one that was started (`/browser`). */
	sentinel?: SentinelApi;
	/**
	 * Run after the capture, in place of React's default for that kind: the
	 * console for caught errors, `reportError` for the other two.
	 */
	onUncaughtError?: RootErrorCallback;
	onCaughtError?: RootErrorCallback;
	onRecoverableError?: RootErrorCallback;
}

/** The three error options of React 19's `createRoot` / `hydrateRoot`. */
export interface RootErrorHandlers {
	onUncaughtError: (error: unknown, errorInfo: ReactErrorInfo) => void;
	onCaughtError: (error: unknown, errorInfo: ReactErrorInfo) => void;
	onRecoverableError: (error: unknown, errorInfo: ReactErrorInfo) => void;
}

/**
 * Error handlers for React 19's root (B3):
 *
 *   createRoot(container, rootErrorHandlers()).render(<App />);
 *
 * - uncaught (no boundary caught it; React unmounts the root): `handled: false`;
 * - caught by an error boundary: `handled: true` (a `<ErrorBoundary>` of this
 *   entry captures its own errors, with its tags, so they are skipped here);
 * - recoverable (React recovered, e.g. from a hydration mismatch): level `warning`.
 *
 * Each event carries the component stack in `contexts.react`. React keeps
 * doing what it shows: the handlers then do what React does by default
 * (log, or `reportError`), unless a callback of the same name is given.
 */
export function rootErrorHandlers(options: RootErrorHandlerOptions = {}): RootErrorHandlers {
	const handle =
		(
			kind: 'uncaught' | 'caught' | 'recoverable',
			fallback: (error: unknown) => void,
			callback: RootErrorCallback | undefined,
		) =>
		(error: unknown, errorInfo: ReactErrorInfo): void => {
			let eventId = '';
			attempt(() => {
				const target = options.sentinel ?? activeSentinel();
				if (!target) return;
				if (kind === 'caught' && errorInfo?.errorBoundary instanceof ErrorBoundary) return;
				eventId = captureOnce(target, error, errorInfo, {
					mechanism: { type: `react.${kind}`, handled: kind !== 'uncaught' },
					level: kind === 'recoverable' ? 'warning' : 'error',
				});
			});
			if (callback) attempt(() => callback(error, errorInfo, eventId));
			else fallback(error);
		};
	return {
		onUncaughtError: handle('uncaught', reportGlobally, options.onUncaughtError),
		onCaughtError: handle(
			'caught',
			(error) => attempt(() => console.error(error)),
			options.onCaughtError,
		),
		onRecoverableError: handle('recoverable', reportGlobally, options.onRecoverableError),
	};
}

export interface ErrorBoundaryFallbackProps {
	error: unknown;
	/** The event id sent to Sentinel (`''` until it is known, or when nothing was sent). */
	eventId: string;
	/** Renders the children again. */
	resetError: () => void;
}

export interface ErrorBoundaryProps {
	children?: ReactNode;
	/** Shown instead of the children after an error. Default: nothing. */
	fallback?: ReactNode | ((props: ErrorBoundaryFallbackProps) => ReactNode);
	/** Tags added to the event of this boundary. */
	tags?: Record<string, Primitive | undefined>;
	/** Called after the capture. */
	onError?: (error: unknown, componentStack: string | undefined, eventId: string) => void;
	/** Called by `resetError`, before the children render again. */
	onReset?: (error: unknown) => void;
	/** The SDK to capture with. Default: the one that was started. */
	sentinel?: SentinelApi;
}

export interface ErrorBoundaryState {
	error: unknown;
	hasError: boolean;
	eventId: string;
}

const CLEAR: ErrorBoundaryState = { error: null, hasError: false, eventId: '' };

/**
 * An error boundary that sends what it catches (React 18 and 19):
 *
 *   <ErrorBoundary fallback={({ resetError }) => <Oops onRetry={resetError} />}>
 *     <Checkout />
 *   </ErrorBoundary>
 *
 * `handled: true`, with the component stack in `contexts.react` and the
 * boundary's `tags`. React's own logging is unchanged.
 */
export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
	override state: ErrorBoundaryState = CLEAR;

	static getDerivedStateFromError(error: unknown): Partial<ErrorBoundaryState> {
		return { error, hasError: true };
	}

	override componentDidCatch(error: unknown, info: ErrorInfo): void {
		let eventId = '';
		attempt(() => {
			const target = this.props.sentinel ?? activeSentinel();
			if (!target) return;
			const context: CaptureContext = {
				mechanism: { type: 'react.errorboundary', handled: true },
				level: 'error',
			};
			if (this.props.tags) context.tags = this.props.tags;
			eventId = captureOnce(target, error, info, context);
		});
		if (eventId) this.setState({ eventId });
		const { onError } = this.props;
		if (onError) attempt(() => onError(error, cleanComponentStack(info.componentStack), eventId));
	}

	resetError: () => void = () => {
		const { error } = this.state;
		const { onReset } = this.props;
		if (onReset) attempt(() => onReset(error));
		this.setState(CLEAR);
	};

	override render(): ReactNode {
		if (!this.state.hasError) return this.props.children;
		const { fallback } = this.props;
		if (typeof fallback === 'function') {
			return fallback({
				error: this.state.error,
				eventId: this.state.eventId,
				resetError: this.resetError,
			});
		}
		return fallback ?? null;
	}
}

export type { CaptureContext, Level, SentinelApi, SentinelOptions } from '../core/sentinel.ts';
