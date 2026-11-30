import { Sentinel } from '../../../src/runtime/deno.ts';

Sentinel.start({ dsn: Deno.args[0], environment: 'test' });
const request = new Request('https://shop.example.com/orders?id=7&token=secret', {
	method: 'POST',
	headers: { authorization: 'Bearer secret', 'content-type': 'application/json' },
});
try {
	JSON.parse('{ not json');
} catch (error) {
	Sentinel.capture(error, { request, tags: { step: 'parse' } });
}
// No flush here: the SDK sends it when the event loop runs out of work.
