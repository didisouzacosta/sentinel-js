import { defineConfig, devices } from '@playwright/test';

// The /browser entry in a real Chromium (W10). `npm run build` first: pages load dist/.
export default defineConfig({
	testDir: 'test/browser',
	testMatch: '**/*.pw.ts',
	fullyParallel: false,
	workers: 1,
	forbidOnly: !!process.env.CI,
	retries: 0,
	timeout: 20_000,
	reporter: process.env.CI ? 'github' : 'list',
	projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
});
