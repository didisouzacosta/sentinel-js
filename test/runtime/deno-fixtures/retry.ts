import { Sentinel } from '../../../src/runtime/deno.ts';

Sentinel.start({ dsn: Deno.args[0] });
Sentinel.capture(new Error('server is down'));
// The server answers 503: the retry waits 30 s, but must not keep the script alive.
