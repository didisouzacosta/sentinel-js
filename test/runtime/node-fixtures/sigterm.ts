// Captures an error, then waits; the test sends SIGTERM, which must flush, then end the process by the signal.
import { Sentinel } from '../../../src/runtime/node.ts';

Sentinel.start({ dsn: process.env.SENTINEL_DSN });
Sentinel.capture(new Error('before sigterm'));
setInterval(() => {}, 1000);
console.log('ready');
