// Runs with `deno test` (not Vitest): the SDK must load in Deno with no npm packages.
import { SDK_NAME, SDK_VERSION } from '../../src/index.ts';

function assert(condition: boolean, message: string): void {
	if (!condition) throw new Error(message);
}

Deno.test('loads the SDK in Deno', () => {
	assert(SDK_NAME === 'sentinel.javascript', `unexpected SDK_NAME ${SDK_NAME}`);
	assert(/^\d+\.\d+\.\d+/.test(SDK_VERSION), `unexpected SDK_VERSION ${SDK_VERSION}`);
});

Deno.test('has the web APIs the SDK relies on', () => {
	assert(typeof fetch === 'function', 'fetch missing');
	assert(typeof crypto.randomUUID === 'function', 'crypto.randomUUID missing');
	assert(typeof TextEncoder === 'function', 'TextEncoder missing');
	assert(typeof AbortSignal.timeout === 'function', 'AbortSignal.timeout missing');
});
