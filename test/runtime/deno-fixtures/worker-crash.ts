import { Sentinel } from '../../../src/runtime/deno.ts';

globalThis.addEventListener('message', (event) => {
	Sentinel.start({ dsn: (event as MessageEvent<string>).data });
	setTimeout(() => {
		throw new Error('worker crash');
	}, 10);
});
