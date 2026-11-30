/**
 * Minimal Cloudflare Worker with Hono (AC3). `GET /orders/:id` throws inside a
 * Hono handler (captured by the middleware); the cron throws outside Hono
 * (captured by `withSentinel`). Run it inside workerd against a Sentinel with
 *   SENTINEL_DSN=... npx vitest run --config examples/worker/vitest.config.ts
 */
import { Hono } from 'hono';
import { withSentinel } from '../../src/runtime/cloudflare.ts';
import { sentinel } from '../../src/runtime/hono.ts';

interface Env {
	SENTINEL_DSN: string;
}

const app = new Hono<{ Bindings: Env }>();
app.use('*', sentinel());
app.get('/', (c) => c.text('sentinel-js worker example'));
app.get('/orders/:id', (c) => {
	throw new Error(`Example worker error for order ${c.req.param('id')}`);
});
app.onError((_error, c) => c.text('internal error', 500));

export default withSentinel(
	(env: Env) => ({
		dsn: env.SENTINEL_DSN,
		release: 'sentinel-js-example@0.1.0',
		environment: 'example',
	}),
	{
		fetch: app.fetch,
		scheduled: async () => {
			throw new Error('Example cron failure');
		},
	},
);
