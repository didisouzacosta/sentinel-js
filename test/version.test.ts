import { describe, expect, it } from 'vitest';
import pkg from '../package.json' with { type: 'json' };
import { SDK_NAME, SDK_VERSION } from '../src/index.ts';

describe('SDK identity', () => {
	it('names the SDK the way the Sentinel server shows it', () => {
		expect(SDK_NAME).toBe('sentinel.javascript');
	});

	it('keeps SDK_VERSION equal to package.json', () => {
		expect(SDK_VERSION).toBe(pkg.version);
	});
});
