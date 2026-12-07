import { describe, expect, it } from 'vitest';
import { parseStack } from '../../src/stack/parse.ts';

const sameOrigin = (path: string | undefined) => !!path?.startsWith('https://app.example.com/');

describe('parseStack: Firefox and Safari', () => {
	it('parses Firefox frames, caller first', () => {
		const stack = [
			'handleClick@https://app.example.com/assets/index-abc.js:12:34',
			'dispatch/<@https://app.example.com/assets/index-abc.js:40:9',
			'async*load@https://app.example.com/assets/index-abc.js:5:1',
			'@https://cdn.example.net/lib.js:1:200',
			'',
		].join('\n');
		expect(parseStack(stack, (p) => p, sameOrigin)).toEqual([
			{ filename: 'https://cdn.example.net/lib.js', lineno: 1, colno: 200, in_app: false },
			{
				function: 'load',
				filename: 'https://app.example.com/assets/index-abc.js',
				lineno: 5,
				colno: 1,
				in_app: true,
			},
			{
				function: 'dispatch/<',
				filename: 'https://app.example.com/assets/index-abc.js',
				lineno: 40,
				colno: 9,
				in_app: true,
			},
			{
				function: 'handleClick',
				filename: 'https://app.example.com/assets/index-abc.js',
				lineno: 12,
				colno: 34,
				in_app: true,
			},
		]);
	});

	it('parses Safari frames, native code and bare locations', () => {
		const stack = [
			'boom@https://app.example.com/app.js:3:20',
			'forEach@[native code]',
			'[native code]',
			'https://app.example.com/app.js:9:4',
			'global code@https://app.example.com/app.js:11:1',
		].join('\n');
		const frames = parseStack(stack, (p) => p, sameOrigin);
		expect(frames.map((f) => [f.function, f.filename, f.lineno, f.in_app])).toEqual([
			['global code', 'https://app.example.com/app.js', 11, true],
			[undefined, 'https://app.example.com/app.js', 9, true],
			[undefined, '[native code]', undefined, false],
			['forEach', '[native code]', undefined, false],
			['boom', 'https://app.example.com/app.js', 3, true],
		]);
	});

	it("reads Firefox's eval location as the calling script and line", () => {
		const frames = parseStack(
			'run@https://app.example.com/app.js line 7 > eval:1:5',
			(p) => p,
			sameOrigin,
		);
		expect(frames).toEqual([
			{ function: 'run', filename: 'https://app.example.com/app.js', lineno: 7, in_app: true },
		]);
	});

	it('skips lines that are not frames, such as a message that ends with a number', () => {
		expect(parseStack('Error: failed on port:8080\nretry later', (p) => p, sameOrigin)).toEqual([]);
	});

	it('makes no frame from a message line, even with an @ or a port in it', () => {
		expect(parseStack('Error: user bob@example.com not found', (p) => p, sameOrigin)).toEqual([]);
		expect(parseStack('failed for bob@db.internal:5432', (p) => p, sameOrigin)).toEqual([]);
	});

	it('keeps a bare URL whose path contains @ whole', () => {
		expect(
			parseStack('https://cdn.jsdelivr.net/npm/pkg@1.2.3/x.js:1:2', (p) => p, sameOrigin),
		).toEqual([
			{
				filename: 'https://cdn.jsdelivr.net/npm/pkg@1.2.3/x.js',
				lineno: 1,
				colno: 2,
				in_app: false,
			},
		]);
		expect(
			parseStack('load@https://cdn.jsdelivr.net/npm/pkg@1.2.3/x.js:4:5', (p) => p, sameOrigin)[0],
		).toMatchObject({ function: 'load', filename: 'https://cdn.jsdelivr.net/npm/pkg@1.2.3/x.js' });
	});

	it('normalizes Firefox filenames like V8 ones', () => {
		const frames = parseStack(
			'f@https://app.example.com/app.js?v=3#x:1:2',
			(p) => p.replace(/[?#].*$/, ''),
			sameOrigin,
		);
		expect(frames[0]?.filename).toBe('https://app.example.com/app.js');
	});

	it('keeps V8 parsing when the stack has V8 lines', () => {
		const frames = parseStack(
			'Error: x\n    at boom (https://app.example.com/app.js:1:2)',
			(p) => p,
			sameOrigin,
		);
		expect(frames).toEqual([
			{
				function: 'boom',
				filename: 'https://app.example.com/app.js',
				lineno: 1,
				colno: 2,
				in_app: true,
			},
		]);
	});
});
