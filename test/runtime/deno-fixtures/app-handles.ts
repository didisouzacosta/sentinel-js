import { Sentinel } from '../../../src/runtime/deno.ts';

Sentinel.start({ dsn: Deno.args[0] });
// The app keeps running after uncaught errors: Deno does not exit, and neither does the SDK.
globalThis.addEventListener('error', (event) => event.preventDefault());
setTimeout(() => {
	throw new Error('kept running');
}, 10);
setTimeout(() => console.log('still running'), 100);
