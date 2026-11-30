import { describe, expect, it } from 'vitest';
import { SDK_NAME, SDK_VERSION } from '../../src/index.ts';

/** Runs inside workerd (vitest.workers.config.ts): the SDK must load there without nodejs_compat. */
describe('Cloudflare Workers runtime', () => {
	it('loads the SDK in workerd', () => {
		expect(navigator.userAgent).toBe('Cloudflare-Workers');
		expect(SDK_NAME).toBe('sentinel.javascript');
		expect(SDK_VERSION).toMatch(/^\d+\.\d+\.\d+/);
	});

	it('has the web APIs the SDK relies on', () => {
		expect(typeof fetch).toBe('function');
		expect(typeof crypto.randomUUID).toBe('function');
		expect(typeof TextEncoder).toBe('function');
		expect(typeof AbortSignal.timeout).toBe('function');
	});
});
