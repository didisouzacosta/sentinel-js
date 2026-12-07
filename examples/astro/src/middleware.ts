import { sentinelMiddleware } from '@didisouzacosta/sentinel/astro';
import { Sentinel } from '@didisouzacosta/sentinel/node';
import type { MiddlewareHandler } from 'astro';

// Node adapter: the Node SDK. On the Cloudflare adapter, use
// `@didisouzacosta/sentinel/cloudflare` and read the DSN from `env` of
// `cloudflare:workers` inside `start`.
export const onRequest: MiddlewareHandler = sentinelMiddleware({
	sentinel: Sentinel,
	start: () => ({
		dsn: process.env.SENTINEL_DSN,
		release: 'sentinel-astro-example@0.2.1',
		environment: 'example',
	}),
});
