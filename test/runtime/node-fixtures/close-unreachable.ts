// Sentinel is unreachable: close() must still settle by its deadline (false), and code after it runs.
import { Sentinel } from '../../../src/runtime/node.ts';

Sentinel.start({ dsn: process.env.SENTINEL_DSN });
Sentinel.capture(new Error('nobody is listening'));
const started = Date.now();
const flushed = await Sentinel.close(500);
console.log(`closed flushed=${flushed} after=${Date.now() - started}`);
