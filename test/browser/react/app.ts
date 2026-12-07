import { Component, createElement as h, type ReactNode, useState } from 'react';
import { createRoot, hydrateRoot } from 'react-dom/client';
import { Sentinel } from '../../../src/runtime/browser.ts';
import { ErrorBoundary, rootErrorHandlers } from '../../../src/runtime/react.ts';

/**
 * The e2e app of the /react entry (react.pw.ts), bundled with React 19 and
 * with React 18. No JSX: the root's typecheck covers it as plain TS.
 */

function Cart(): ReactNode {
	const [broken, setBroken] = useState(false);
	if (broken) throw new RangeError('Quantity out of range');
	return h(
		'button',
		{ type: 'button', id: 'crash-cart', onClick: () => setBroken(true) },
		'Break the cart',
	);
}

function Widget(): ReactNode {
	const [broken, setBroken] = useState(false);
	if (broken) throw new TypeError('Widget lost its data');
	return h(
		'button',
		{ type: 'button', id: 'crash-widget', onClick: () => setBroken(true) },
		'Break the widget',
	);
}

function Exploding(): ReactNode {
	const [broken, setBroken] = useState(false);
	if (broken) throw new Error('Nobody caught this');
	return h(
		'button',
		{ type: 'button', id: 'crash-root', onClick: () => setBroken(true) },
		'Break the page',
	);
}

/** A boundary of the app's own, not Sentinel's. */
class PlainBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
	override state = { failed: false };
	static getDerivedStateFromError(): { failed: boolean } {
		return { failed: true };
	}
	override render(): ReactNode {
		return this.state.failed
			? h('p', { id: 'plain-fallback' }, 'Widget unavailable')
			: this.props.children;
	}
}

function App(): ReactNode {
	return h(
		'main',
		null,
		h(
			ErrorBoundary,
			{
				tags: { area: 'cart' },
				fallback: ({ eventId, resetError }) =>
					h(
						'div',
						{ id: 'fallback' },
						h('p', null, 'Sorry, the cart broke.'),
						h('code', { id: 'event-id' }, eventId),
						h('button', { type: 'button', id: 'retry', onClick: resetError }, 'Try again'),
					),
			},
			h(Cart),
		),
		h(PlainBoundary, null, h(Widget)),
		h(Exploding),
	);
}

function Greeting(): ReactNode {
	return h('p', null, typeof window === 'undefined' ? 'server' : 'client');
}

const app = {
	start(dsn: string): void {
		Sentinel.start({ dsn, release: 'shop@3.0.0', environment: 'test' });
		const container = document.getElementById('app');
		if (container) createRoot(container, rootErrorHandlers()).render(h(App));
	},
	/** A hydration mismatch, which React recovers from by rendering on the client. */
	hydrateMismatch(): void {
		const container = document.getElementById('hydrate');
		if (!container) return;
		container.innerHTML = '<p>server</p>';
		hydrateRoot(container, h(Greeting), rootErrorHandlers());
	},
};

(window as unknown as { app: typeof app; appReady: boolean }).app = app;
(window as unknown as { appReady: boolean }).appReady = true;
