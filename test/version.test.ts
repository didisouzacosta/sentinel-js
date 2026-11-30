import { describe, expect, it } from 'vitest';
import jsr from '../jsr.json' with { type: 'json' };
import pkg from '../package.json' with { type: 'json' };
import { SDK_NAME, SDK_VERSION } from '../src/index.ts';

describe('SDK identity', () => {
	it('names the SDK the way the Sentinel server shows it', () => {
		expect(SDK_NAME).toBe('sentinel.javascript');
	});

	it('keeps SDK_VERSION equal to package.json', () => {
		expect(SDK_VERSION).toBe(pkg.version);
	});

	it('publishes the same name, version, license and entries on JSR as on npm', () => {
		expect(jsr.name).toBe(pkg.name);
		expect(jsr.version).toBe(pkg.version);
		expect(jsr.license).toBe(pkg.license);
		expect(Object.keys(jsr.exports)).toEqual(
			Object.keys(pkg.exports).filter((entry) => entry !== './package.json'),
		);
	});
});
