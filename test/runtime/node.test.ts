import { type ChildProcess, spawn } from 'node:child_process';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { eventOf } from '../support/fakes.ts';

/** R9: the Node hooks, checked in real child processes against a local HTTP server. */

interface Received {
	headers: IncomingMessage['headers'];
	body: string;
}

let server: Server;
let received: Received[];
let respond: (request: IncomingMessage, response: ServerResponse, index: number) => void;
let dsn: string;

beforeEach(async () => {
	received = [];
	respond = (_req, res) => {
		res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"id":"ok"}');
	};
	server = createServer((req, res) => {
		const chunks: Buffer[] = [];
		req.on('data', (chunk: Buffer) => chunks.push(chunk));
		req.on('end', () => {
			received.push({ headers: req.headers, body: Buffer.concat(chunks).toString('utf8') });
			respond(req, res, received.length - 1);
		});
	});
	await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
	dsn = `http://testkey@127.0.0.1:${(server.address() as AddressInfo).port}/1`;
});

afterEach(async () => {
	await new Promise<void>((resolve) => server.close(() => resolve()));
});

interface Run {
	code: number | null;
	signal: NodeJS.Signals | null;
	stdout: string;
	stderr: string;
}

function start(
	fixture: string,
	nodeArgs: string[] = [],
	targetDsn: () => string = () => dsn,
): { child: ChildProcess; done: Promise<Run> } {
	const child = spawn(
		process.execPath,
		[
			'--experimental-strip-types',
			'--no-warnings',
			...nodeArgs,
			fileURLToPath(new URL(`./node-fixtures/${fixture}`, import.meta.url)),
		],
		{
			env: { ...process.env, SENTINEL_DSN: targetDsn(), NODE_OPTIONS: '' },
			stdio: ['ignore', 'pipe', 'pipe'],
		},
	);
	let stdout = '';
	let stderr = '';
	child.stdout?.on('data', (chunk: Buffer) => {
		stdout += chunk.toString();
	});
	child.stderr?.on('data', (chunk: Buffer) => {
		stderr += chunk.toString();
	});
	const done = new Promise<Run>((resolve) => {
		child.on('exit', (code, signal) => resolve({ code, signal, stdout, stderr }));
	});
	return { child, done };
}

function exceptionOf(index = 0) {
	return (
		eventOf(received[index]?.body ?? '').exception as { values: Array<Record<string, unknown>> }
	).values[0];
}

describe('Node runtime', () => {
	it('flushes a handled error on beforeExit', async () => {
		const run = await start('handled-then-exit.ts').done;
		expect(run.code).toBe(0);
		expect(received).toHaveLength(1);
		expect(received[0]?.headers['x-sentry-auth']).toContain('sentry_key=testkey');
		const event = eventOf(received[0]?.body ?? '');
		expect(event).toMatchObject({ platform: 'node', contexts: { runtime: { name: 'node' } } });
		expect(exceptionOf()).toMatchObject({
			value: 'handled before exit',
			mechanism: { handled: true },
		});
	});

	it('captures an uncaught exception, then exits with code 1 and prints it', async () => {
		const run = await start('uncaught.ts').done;
		expect(run.code).toBe(1);
		expect(run.stderr).toContain('uncaught crash');
		expect(eventOf(received[0]?.body ?? '').level).toBe('fatal');
		expect(exceptionOf()).toMatchObject({
			type: 'TypeError',
			value: 'uncaught crash',
			mechanism: { type: 'onuncaughtexception', handled: false },
		});
		const frames =
			(exceptionOf()?.stacktrace as { frames: Array<{ filename: string }> } | undefined)?.frames ??
			[];
		expect(frames.at(-1)?.filename).toBe('test/runtime/node-fixtures/uncaught.ts');
	});

	it('captures an unhandled rejection that crashes the process (default mode)', async () => {
		const run = await start('rejection.ts').done;
		expect(run.code).toBe(1);
		expect(run.stdout).not.toContain('still alive');
		expect(exceptionOf()).toMatchObject({
			type: 'RangeError',
			mechanism: { type: 'onunhandledrejection', handled: false },
		});
	});

	it('captures rejections without exiting under --unhandled-rejections=warn', async () => {
		const run = await start('rejection.ts', ['--unhandled-rejections=warn']).done;
		expect(run.code).toBe(0);
		expect(run.stdout).toContain('still alive');
		expect(exceptionOf()).toMatchObject({
			mechanism: { type: 'onunhandledrejection', handled: false },
		});
	});

	it('does not exit when the app has its own uncaughtException listener', async () => {
		const run = await start('own-handler.ts').done;
		expect(run.code).toBe(0);
		expect(run.stdout).toContain('app handled it');
		expect(run.stdout).toContain('still alive');
		expect(exceptionOf()).toMatchObject({
			value: 'caught by the app',
			mechanism: { handled: false },
		});
	});

	it('still exits with code 1 and prints the crash when Sentinel is unreachable', async () => {
		const started = Date.now();
		const run = await start('uncaught.ts', [], () => 'http://k@127.0.0.1:9/1').done;
		expect(run.code).toBe(1);
		expect(run.stderr).toContain('uncaught crash');
		expect(Date.now() - started).toBeLessThan(8_000);
	});

	it('settles close() by its deadline when Sentinel is unreachable', async () => {
		respond = () => {}; // never answer: the request hangs
		const run = await start('close-unreachable.ts').done;
		expect(run.code).toBe(0);
		const match = /closed flushed=(\w+) after=(\d+)/.exec(run.stdout);
		expect(match?.[1]).toBe('false');
		expect(Number(match?.[2])).toBeLessThan(2_000);
	});

	it("keeps Node's warning and exit code under --unhandled-rejections=warn-with-error-code", async () => {
		const run = await start('rejection.ts', ['--unhandled-rejections=warn-with-error-code']).done;
		expect(run.code).toBe(1);
		expect(run.stdout).toContain('still alive');
		// (the warning itself is hidden here: children run with --no-warnings, which the SDK respects)
		expect(eventOf(received[0]?.body ?? '').level).toBe('error');
	});

	it('on SIGTERM retries a failed send right away, then ends by the signal', async () => {
		respond = (_req, res, index) => {
			if (index === 0) res.writeHead(503).end();
			else res.writeHead(200).end('{"id":"ok"}');
		};
		const { child, done } = start('sigterm.ts');
		await new Promise<void>((resolve) => {
			const check = setInterval(() => {
				if (received.length >= 1) {
					clearInterval(check);
					resolve();
				}
			}, 10);
		});
		child.kill('SIGTERM');
		const run = await done;
		expect(run.signal).toBe('SIGTERM');
		expect(received).toHaveLength(2);
		// the same event, sent again
		expect(eventOf(received[1]?.body ?? '')).toEqual(eventOf(received[0]?.body ?? ''));
	});
});
