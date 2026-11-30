import { cloudflareTest } from '@cloudflare/vitest-plugin';
import { defineConfig } from 'vitest/config';

// Runs test/runtime/workerd.test.ts inside workerd, with no nodejs_compat flag:
// the SDK must work on a plain Worker.
export default defineConfig({
	plugins: [
		cloudflareTest({
			miniflare: { compatibilityDate: '2026-11-01' },
		}),
	],
	test: {
		include: ['test/runtime/workerd.test.ts'],
	},
});
