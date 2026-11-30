import { configDefaults, defineConfig } from 'vitest/config';

// Node runs everything except the runtime-specific suites (workerd and Deno have their own runners).
export default defineConfig({
	test: {
		exclude: [...configDefaults.exclude, 'test/runtime/**'],
	},
});
