// The app has its own uncaughtException listener: the SDK captures but does not exit.
import { Sentinel } from '../../../src/runtime/node.ts';

Sentinel.start({ dsn: process.env.SENTINEL_DSN });
process.on('uncaughtException', () => {
	console.log('app handled it');
});
setTimeout(() => {
	throw new Error('caught by the app');
}, 10);
setTimeout(() => {
	console.log('still alive');
}, 300);
