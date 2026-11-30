/**
 * Minimal Deno app (AC3). Sends one handled error, then crashes with an
 * uncaught exception: both should appear in Sentinel. The only permission is
 * the network, to the DSN host:
 *
 *   deno run --allow-net=<host> examples/deno/main.ts https://<key>@<host>/<project>
 */
import { Sentinel } from '../../src/runtime/deno.ts';

const started = Sentinel.start({
	dsn: Deno.args[0],
	release: 'sentinel-js-example@0.1.0',
	environment: 'example',
});
if (!started) {
	console.error('Pass a valid DSN as the first argument.');
	Deno.exit(2);
}

Sentinel.setTag('example', 'deno');
Sentinel.setUser({ id: 'example-user' });
Sentinel.addBreadcrumb({ category: 'example', message: 'starting', level: 'info' });

function parseOrder(raw: string): unknown {
	return JSON.parse(raw);
}

try {
	parseOrder('{ not json');
} catch (error) {
	// A Request from Deno.serve can be passed as is: only safe headers and a masked URL are sent.
	const request = new Request('https://shop.example.com/orders?id=7&token=secret', {
		method: 'POST',
		headers: { authorization: 'Bearer secret', 'content-type': 'application/json' },
	});
	Sentinel.capture(error, { tags: { step: 'parse-order' }, request });
}

setTimeout(() => {
	throw new Error('Example uncaught error from sentinel-js (Deno)');
}, 100);
