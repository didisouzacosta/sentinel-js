import { cloudflareTest } from '@cloudflare/vitest-plugin';
import { defineConfig } from 'vitest/config';

// Runs examples/worker inside workerd against a real Sentinel (AC3):
//   SENTINEL_DSN=http://<key>@127.0.0.1:8787/<project> npx vitest run --config examples/worker/vitest.config.ts
export default defineConfig({
	plugins: [
		cloudflareTest({
			miniflare: {
				compatibilityDate: '2026-11-01',
				bindings: { SENTINEL_DSN: process.env.SENTINEL_DSN ?? '' },
			},
		}),
	],
	test: { include: ['examples/worker/run.workerd.ts'] },
});
