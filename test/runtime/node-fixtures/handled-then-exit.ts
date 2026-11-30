// Captures a handled error, then lets the event loop end: beforeExit must flush it.
import { Sentinel } from '../../../src/runtime/node.ts';

Sentinel.start({ dsn: process.env.SENTINEL_DSN });
Sentinel.capture(new Error('handled before exit'));
