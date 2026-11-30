// An uncaught exception: captured as fatal, then the process exits with code 1 like Node does.
import { Sentinel } from '../../../src/runtime/node.ts';

Sentinel.start({ dsn: process.env.SENTINEL_DSN });
setTimeout(() => {
	throw new TypeError('uncaught crash');
}, 10);
