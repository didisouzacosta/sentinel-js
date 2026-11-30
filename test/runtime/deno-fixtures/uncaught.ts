import { Sentinel } from '../../../src/runtime/deno.ts';

Sentinel.start({ dsn: Deno.args[0], release: 'fixture@1.0.0' });
Sentinel.setTag('fixture', 'uncaught');
setTimeout(() => {
	throw new Error('deno uncaught');
}, 10);
