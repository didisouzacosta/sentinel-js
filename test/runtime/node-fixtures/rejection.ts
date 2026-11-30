// An unhandled rejection. In Node's default mode it crashes the process; with
// --unhandled-rejections=warn the process keeps running and prints "still alive".
import { Sentinel } from '../../../src/runtime/node.ts';

Sentinel.start({ dsn: process.env.SENTINEL_DSN });
void Promise.reject(new RangeError('unhandled rejection'));
setTimeout(() => {
	console.log('still alive');
}, 300);
