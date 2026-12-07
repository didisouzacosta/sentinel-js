/**
 * Astro example (C2): browser errors through the integration, server-route
 * errors through the middleware (src/middleware.ts).
 *
 *   npm run build --prefix ../..      # the SDK's dist/
 *   npm install && PUBLIC_SENTINEL_DSN=https://<key>@<host>/<project> npm run build
 *   SENTINEL_DSN=https://<key>@<host>/<project> npm start
 *
 * The browser DSN is read at build time (it ends up in the page's JS, which
 * is fine: a DSN can only send events); the server one at run time.
 */
import node from '@astrojs/node';
import sentinel from '@didisouzacosta/sentinel/astro';
import { defineConfig } from 'astro/config';

export default defineConfig({
	output: 'server',
	adapter: node({ mode: 'standalone' }),
	integrations: [
		sentinel({
			dsn: process.env.PUBLIC_SENTINEL_DSN,
			release: 'sentinel-astro-example@0.2.1',
			environment: 'example',
		}),
	],
});
