import { describe, expect, it } from 'vitest';
import { anonymizeHome, isInApp, MAX_FRAMES, parseStack } from '../../src/stack/parse.ts';

// Real traces (paths shortened): Node 26 and Deno 2.9 print the same V8 format.
const NODE_ASYNC = `PaymentError: Card declined
    at pay (file:///app/src/checkout.mjs:2:42)
    at async main (file:///app/src/main.mjs:4:31)`;

const NODE_CALLBACK = `TypeError: Cannot read properties of null (reading 'x')
    at file:///app/src/job.mjs:6:78
    at Array.map (<anonymous>)
    at file:///app/src/job.mjs:6:61
    at process.processTicksAndRejections (node:internal/process/task_queues:105:5)`;

const NODE_CJS = `Error: boom
    at Object.<anonymous> (/app/server.js:10:9)
    at new Store (/app/node_modules/store/index.js:3:11)
    at Module._compile (node:internal/modules/cjs/loader:1554:14)`;

const WORKERD = `Error: upstream failed
    at Object.fetch (index.js:120:15)
    at async jsonError (index.js:5:3)`;

const DENO_INTERNAL = `Error: no
    at handler (file:///srv/main.ts:3:9)
    at ext:deno_http/00_serve.ts:403:26`;

/** Real Deno 2.9 output (paths shortened): top-level await, a class method, a jsr dependency. */
const DENO_REAL = `Error: boom
    at check (https://jsr.io/@std/assert/1.0.0/assert.ts:21:11)
    at inner (file:///srv/app/main.ts:1:57)
    at async file:///srv/app/main.ts:3:7`;

const EVAL = `Error: from eval
    at eval (eval at run (/app/a.js:2:10), <anonymous>:1:7)
    at run (/app/a.js:2:10)`;

describe('parseStack', () => {
	it('orders frames caller first and strips file:// and async', () => {
		expect(parseStack(NODE_ASYNC)).toEqual([
			{
				function: 'main',
				filename: '/app/src/main.mjs',
				lineno: 4,
				colno: 31,
				in_app: true,
			},
			{
				function: 'pay',
				filename: '/app/src/checkout.mjs',
				lineno: 2,
				colno: 42,
				in_app: true,
			},
		]);
	});

	it('handles anonymous frames, native frames and node internals', () => {
		const frames = parseStack(NODE_CALLBACK);
		expect(frames.map((f) => [f.function, f.filename, f.lineno, f.in_app])).toEqual([
			['process.processTicksAndRejections', 'node:internal/process/task_queues', 105, false],
			[undefined, '/app/src/job.mjs', 6, true],
			['Array.map', '<anonymous>', undefined, false],
			[undefined, '/app/src/job.mjs', 6, true],
		]);
	});

	it('marks node_modules as not in app and keeps `new` and Object.<anonymous>', () => {
		const frames = parseStack(NODE_CJS);
		expect(frames.map((f) => [f.function, f.in_app])).toEqual([
			['Module._compile', false],
			['new Store', false],
			['Object.<anonymous>', true],
		]);
	});

	it('parses workerd bundle frames', () => {
		expect(parseStack(WORKERD).at(-1)).toEqual({
			function: 'Object.fetch',
			filename: 'index.js',
			lineno: 120,
			colno: 15,
			in_app: true,
		});
	});

	it('keeps the Workers runtime out of the app (real D1 failure seen in the pilot)', () => {
		const frames = parseStack(
			[
				'Error: D1_ERROR: no such table: businesses: SQLITE_ERROR',
				'    at D1DatabaseSessionAlwaysPrimary._sendOrThrow (cloudflare-internal:d1-api:191:19)',
				'    at async cloudflare-internal:d1-api:413:19',
				'    at async time (index.js:12054:14)',
			].join('\n'),
		);
		expect(frames.map((f) => [f.filename, f.in_app])).toEqual([
			['index.js', true],
			['cloudflare-internal:d1-api', false],
			['cloudflare-internal:d1-api', false],
		]);
	});

	it('treats Deno ext: frames as runtime code', () => {
		expect(parseStack(DENO_INTERNAL).map((f) => f.in_app)).toEqual([false, true]);
	});

	it('takes the evaluated code location from eval frames', () => {
		expect(parseStack(EVAL).at(-1)).toMatchObject({
			function: 'eval',
			filename: '<anonymous>',
			lineno: 1,
			colno: 7,
			in_app: false,
		});
	});

	it('sends only the normalized path, never the absolute one', () => {
		const [frame] = parseStack('Error\n    at f (/home/me/app/src/a.ts:1:2)', (path) =>
			path.replace('/home/me/app/', ''),
		);
		expect(frame).toEqual({
			function: 'f',
			filename: 'src/a.ts',
			lineno: 1,
			colno: 2,
			in_app: true,
		});
		expect(JSON.stringify(frame)).not.toContain('/home/me');
	});

	it('keeps only the 100 frames nearest the throw', () => {
		const lines = Array.from({ length: 150 }, (_, i) => `    at f${i} (/app/a.js:${i + 1}:1)`);
		const frames = parseStack(`Error: deep\n${lines.join('\n')}`);
		expect(frames).toHaveLength(MAX_FRAMES);
		expect(frames.at(-1)?.function).toBe('f0');
		expect(frames[0]?.function).toBe('f99');
	});

	it('keeps Promise.all and native frames out of the app, without a fake filename', () => {
		const frames = parseStack(
			'Error: x\n    at load (/app/a.js:3:9)\n    at async Promise.all (index 0)\n    at async main (/app/a.js:9:1)',
		);
		expect(frames[1]).toEqual({ function: 'Promise.all', in_app: false });
	});

	it('skips message lines that look like frames', () => {
		const frames = parseStack(
			'Error: Lookup failed\n  at least one id is required\n    at find (/app/a.js:1:1)',
		);
		expect(frames.map((f) => f.function)).toEqual(['find']);
	});

	it('reads Windows file URLs', () => {
		expect(parseStack('Error\n    at f (file:///C:/app/a.mjs:2:3)')[0]?.filename).toBe(
			'C:/app/a.mjs',
		);
	});

	it('ignores message lines and empty stacks', () => {
		expect(parseStack('Error: line one\nline two\n    at f (/a.js:1:1)')).toHaveLength(1);
		expect(parseStack(undefined)).toEqual([]);
		expect(parseStack('')).toEqual([]);
	});
});

describe('anonymizeHome', () => {
	it.each([
		['/Users/alice/dev/app/src/a.ts', '~/dev/app/src/a.ts'],
		['/home/bob/app/index.js', '~/app/index.js'],
		['/root/app.js', '~/app.js'],
		['/var/home/dave/app/a.ts', '~/app/a.ts'],
		['/export/home/erin/a.ts', '~/a.ts'],
		['/mnt/c/Users/frank/app/a.ts', '~/app/a.ts'],
		['/System/Volumes/Data/Users/gina/a.ts', '~/a.ts'],
		['C:\\Users\\carol\\app\\a.js', '~/app/a.js'],
		['C:/Users/carol/app/a.js', '~/app/a.js'],
		['index.js', 'index.js'],
		['/srv/app/a.js', '/srv/app/a.js'],
		['/Usersx/a.js', '/Usersx/a.js'],
	])('%s → %s', (path, expected) => {
		expect(anonymizeHome(path)).toBe(expected);
	});
});

describe('Deno stacks', () => {
	it('keeps app frames in app and the jsr dependency out (real Deno 2 output)', () => {
		expect(parseStack(DENO_REAL)).toEqual([
			{ filename: '/srv/app/main.ts', lineno: 3, colno: 7, in_app: true },
			{ function: 'inner', filename: '/srv/app/main.ts', lineno: 1, colno: 57, in_app: true },
			{
				function: 'check',
				filename: 'https://jsr.io/@std/assert/1.0.0/assert.ts',
				lineno: 21,
				colno: 11,
				in_app: false,
			},
		]);
	});
});

describe('isInApp', () => {
	it.each([
		['/app/src/a.ts', true],
		['src/a.ts', true],
		['index.js', true],
		['/app/node_modules/hono/dist/index.js', false],
		['C:\\app\\node_modules\\x.js', false],
		['node:fs', false],
		['ext:core/01_core.js', false],
		['cloudflare-internal:d1-api', false],
		['cloudflare:workers', false],
		['deno:runtime/js', false],
		['C:/app/a.js', true],
		['https://jsr.io/@std/assert/1.0.0/equals.ts', false],
		['https://deno.land/x/oak@v17.0.0/mod.ts', false],
		['http://localhost:8000/dep.ts', false],
		['/Users/ana/Library/Caches/deno/npm/registry.npmjs.org/hono/4.0.0/dist/index.js', false],
		['/home/ana/code/deno/npm/esm/app.js', true],
		['/home/ana/.cache/deno/npm/npm.example.com/x/1.0.0/a.js', false],
		['C:\\Users\\ana\\AppData\\Local\\deno\\npm\\registry.npmjs.org\\x\\1.0.0\\a.js', false],
		['file:///app/a.js', true],
		['<anonymous>', false],
		[undefined, false],
	])('%s → %s', (path, expected) => {
		expect(isInApp(path)).toBe(expected);
	});
});
