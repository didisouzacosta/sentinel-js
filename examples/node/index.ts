/**
 * Minimal Node app (AC3). Sends one handled error, then crashes with an
 * uncaught exception: both should appear in Sentinel.
 *
 *   SENTINEL_DSN=https://<key>@<host>/<project> node --experimental-strip-types examples/node/index.ts
 */
import { Sentinel } from '../../src/runtime/node.ts';

const started = Sentinel.start({
	dsn: process.env.SENTINEL_DSN,
	release: 'sentinel-js-example@0.1.0',
	environment: 'example',
});
if (!started) {
	console.error('Set SENTINEL_DSN to a valid DSN.');
	process.exit(2);
}

Sentinel.setTag('example', 'node');
Sentinel.setUser({ id: 'example-user' });
Sentinel.addBreadcrumb({ category: 'example', message: 'starting', level: 'info' });

function parseOrder(raw: string): unknown {
	return JSON.parse(raw);
}

try {
	parseOrder('{ not json');
} catch (error) {
	Sentinel.capture(error, {
		tags: { step: 'parse-order' },
		request: {
			url: 'https://shop.example.com/orders?id=7&token=secret',
			method: 'POST',
			headers: { authorization: 'Bearer secret', 'content-type': 'application/json' },
		},
	});
}

setTimeout(() => {
	throw new Error('Example uncaught error from sentinel-js');
}, 100);
