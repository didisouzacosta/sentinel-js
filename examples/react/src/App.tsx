import { Sentinel } from '@didisouzacosta/sentinel/browser';
import { ErrorBoundary } from '@didisouzacosta/sentinel/react';
import { useState } from 'react';

function Cart() {
	const [broken, setBroken] = useState(false);
	if (broken) throw new RangeError('Quantity out of range');
	return (
		<button type="button" onClick={() => setBroken(true)}>
			Break the cart (caught by a boundary)
		</button>
	);
}

function Page() {
	const [broken, setBroken] = useState(false);
	if (broken) throw new Error('Nobody caught this');
	return (
		<button type="button" onClick={() => setBroken(true)}>
			Break the page (uncaught: React unmounts it)
		</button>
	);
}

export function App() {
	return (
		<main>
			<h1>Sentinel React example</h1>
			<ErrorBoundary
				tags={{ area: 'cart' }}
				fallback={({ eventId, resetError }) => (
					<div role="alert">
						<p>The cart broke. Reference: {eventId || '—'}</p>
						<button type="button" onClick={resetError}>
							Try again
						</button>
					</div>
				)}
			>
				<Cart />
			</ErrorBoundary>
			<button
				type="button"
				onClick={() => {
					try {
						JSON.parse('{not json');
					} catch (error) {
						Sentinel.capture(error, { tags: { flow: 'checkout' } });
					}
				}}
			>
				Capture a handled error
			</button>
			<Page />
		</main>
	);
}
