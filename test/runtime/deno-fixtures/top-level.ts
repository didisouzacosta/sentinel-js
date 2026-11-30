import { Sentinel } from '../../../src/runtime/deno.ts';

Sentinel.start({ dsn: Deno.args[0] });
throw new Error('deno top level');
