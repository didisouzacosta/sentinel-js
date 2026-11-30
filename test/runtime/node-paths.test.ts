import { describe, expect, it } from 'vitest';
import { pathNormalizer, rejectionMode } from '../../src/runtime/node.ts';

describe('pathNormalizer', () => {
	const posix = pathNormalizer('/srv/app', '/home/alice', false);
	const windows = pathNormalizer('C:\\Users\\alice\\app', 'C:\\Users\\alice', true);

	it('makes paths under the working directory relative', () => {
		expect(posix('/srv/app/src/a.ts')).toBe('src/a.ts');
		expect(windows('C:\\Users\\alice\\app\\src\\a.ts')).toBe('src/a.ts');
		expect(windows('c:/users/alice/app/src/a.mjs')).toBe('src/a.mjs');
	});

	it('replaces the home directory with ~ outside the working directory', () => {
		expect(posix('/home/alice/.npm/_npx/x/index.js')).toBe('~/.npm/_npx/x/index.js');
		expect(windows('C:\\Users\\alice\\AppData\\x.js')).toBe('~/AppData/x.js');
		expect(posix('/home/alicex/a.js')).toBe('/home/alicex/a.js');
	});

	it('leaves other paths alone', () => {
		expect(posix('/usr/lib/node_modules/x.js')).toBe('/usr/lib/node_modules/x.js');
		expect(posix('node:internal/timers')).toBe('node:internal/timers');
		expect(pathNormalizer('', '', false)('/a/b.js')).toBe('/a/b.js');
	});
});

describe('rejectionMode', () => {
	it('reads both flag forms; the last one wins', () => {
		expect(rejectionMode(['--unhandled-rejections=warn'])).toBe('warn');
		expect(rejectionMode(['--unhandled-rejections', 'none'])).toBe('none');
		expect(rejectionMode(['--unhandled-rejections=warn', '--unhandled-rejections=strict'])).toBe(
			'strict',
		);
		expect(rejectionMode(['--max-old-space-size=100'])).toBeUndefined();
	});
});
