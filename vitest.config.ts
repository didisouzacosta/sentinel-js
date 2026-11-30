import { configDefaults, defineConfig } from 'vitest/config';

// Node runs the unit tests and the Node runtime suite; workerd and Deno have their own runners.
export default defineConfig({
	test: {
		exclude: [
			...configDefaults.exclude,
			'test/runtime/workerd.test.ts',
			'test/runtime/deno.test.ts',
		],
		testTimeout: 15_000,
	},
});
