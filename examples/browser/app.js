/**
 * Minimal browser app (C1). Each button sends one event to Sentinel.
 *
 *   npm run build
 *   node examples/browser/serve.mjs
 *   open "http://127.0.0.1:4173/?dsn=https://<key>@<host>/<project>"
 *
 * The DSN is public (it can only send events), so a query parameter is fine
 * for this example; a real app puts it in its build config.
 */
import { Sentinel } from '@didisouzacosta/sentinel/browser';

const status = document.querySelector('#status');
const dsn = new URLSearchParams(location.search).get('dsn') ?? undefined;

const started = Sentinel.start({
	dsn,
	release: 'sentinel-js-example@0.2.0',
	environment: 'example',
});
status.textContent = started
	? 'Sending to Sentinel. Click a button, then look at the project in Sentinel.'
	: 'Add ?dsn=https://<key>@<host>/<project> to the address.';

Sentinel.setTag('example', 'browser');
Sentinel.setUser({ id: 'example-user' });

function parseOrder(raw) {
	return JSON.parse(raw);
}

document.querySelector('#throw').addEventListener('click', () => {
	parseOrder('{ not json');
});
document.querySelector('#reject').addEventListener('click', () => {
	Promise.reject(new TypeError('Payment provider timed out'));
});
document.querySelector('#capture').addEventListener('click', () => {
	try {
		parseOrder('{ still not json');
	} catch (error) {
		Sentinel.capture(error, {
			tags: { flow: 'checkout' },
			contexts: { order: { id: 'example-42' } },
		});
	}
});
document.querySelector('#fetch').addEventListener('click', async () => {
	await fetch('/missing-endpoint?token=hidden').catch(() => {});
	Sentinel.capture({ message: 'Order list failed to load', level: 'warning' });
});
