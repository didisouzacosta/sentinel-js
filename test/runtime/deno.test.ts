// Runs with `deno test` (not Vitest): the SDK must load in Deno with no npm packages.
// R10 is checked in real child processes that get only `--allow-net=127.0.0.1`.
import { SDK_NAME, SDK_VERSION } from '../../src/index.ts';

function assert(condition: boolean, message: string): void {
	if (!condition) throw new Error(message);
}

function assertEquals(actual: unknown, expected: unknown, message: string): void {
	const a = JSON.stringify(actual);
	const e = JSON.stringify(expected);
	if (a !== e) throw new Error(`${message}: expected ${e}, got ${a}`);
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

interface Received {
	auth: string | null;
	body: string;
}

interface Run {
	code: number;
	stdout: string;
	stderr: string;
	ms: number;
	received: Received[];
}

type Event = Record<string, unknown>;

function eventOf(body: string): Event {
	return JSON.parse(body.split('\n')[2] ?? '{}');
}

/** Runs a fixture against a local ingest server that answers with `status`. */
async function run(fixture: string, status = 200, extraArgs: string[] = []): Promise<Run> {
	const received: Received[] = [];
	const server = Deno.serve({ hostname: '127.0.0.1', port: 0, onListen: () => {} }, async (req) => {
		received.push({ auth: req.headers.get('x-sentry-auth'), body: await req.text() });
		return new Response('{"id":"ok"}', { status });
	});
	const dsn = `http://testkey@127.0.0.1:${server.addr.port}/1`;
	const started = Date.now();
	try {
		const output = await new Deno.Command(Deno.execPath(), {
			args: [
				'run',
				'--no-prompt',
				'--no-config',
				'--allow-net=127.0.0.1',
				...extraArgs,
				// A file URL, not a path: a checkout path with spaces stays valid.
				new URL(`./deno-fixtures/${fixture}`, import.meta.url).href,
				dsn,
			],
			stdout: 'piped',
			stderr: 'piped',
		}).output();
		const decoder = new TextDecoder();
		return {
			code: output.code,
			stdout: decoder.decode(output.stdout),
			stderr: decoder.decode(output.stderr),
			ms: Date.now() - started,
			received,
		};
	} finally {
		await server.shutdown();
	}
}

function onlyEvent(result: Run): Event {
	assertEquals(result.received.length, 1, `events received (stderr: ${result.stderr})`);
	const first = result.received[0];
	assert(first !== undefined, 'no event');
	assert(first.auth?.includes('sentry_key=testkey') === true, 'missing X-Sentry-Auth');
	return eventOf(first.body);
}

function exceptionOf(event: Event) {
	const values = (event.exception as { values: Array<Record<string, unknown>> }).values;
	const last = values[values.length - 1];
	assert(last !== undefined, 'no exception value');
	return last as {
		type: string;
		value: string;
		mechanism: { type: string; handled: boolean };
		stacktrace: { frames: Array<{ filename?: string; in_app?: boolean }> };
	};
}

Deno.test('an uncaught error is sent as fatal, printed, and the process exits 1', async () => {
	const result = await run('uncaught.ts');
	assertEquals(result.code, 1, 'exit code');
	assert(result.stderr.includes('error: Uncaught'), `stderr: ${result.stderr}`);
	assert(result.stderr.includes('deno uncaught'), `stderr: ${result.stderr}`);
	const event = onlyEvent(result);
	assertEquals(event.level, 'fatal', 'level');
	assertEquals(event.platform, 'javascript', 'platform');
	assertEquals((event.tags as Record<string, string>).fixture, 'uncaught', 'tags');
	const contexts = event.contexts as { runtime: { name: string; version: string } };
	assertEquals(contexts.runtime.name, 'deno', 'runtime');
	assertEquals(contexts.runtime.version, Deno.version.deno, 'runtime version');
	const exception = exceptionOf(event);
	assertEquals(exception.mechanism.type, 'onerror', 'mechanism type');
	assertEquals(exception.mechanism.handled, false, 'mechanism handled');
	const top = exception.stacktrace.frames[exception.stacktrace.frames.length - 1];
	assertEquals(top?.filename, 'uncaught.ts', 'top frame filename');
	assertEquals(top?.in_app, true, 'top frame in_app');
});

Deno.test('a throw at the top level of the main module is sent as an unhandled rejection', async () => {
	const result = await run('top-level.ts');
	assertEquals(result.code, 1, 'exit code');
	assert(result.stderr.includes('error: Uncaught (in promise)'), `stderr: ${result.stderr}`);
	const exception = exceptionOf(onlyEvent(result));
	assertEquals(exception.value, 'deno top level', 'value');
	assertEquals(exception.mechanism.type, 'onunhandledrejection', 'mechanism type');
	assertEquals(exception.mechanism.handled, false, 'mechanism handled');
});

Deno.test('when the app prevents the exit, it keeps running and the event is an error', async () => {
	const result = await run('app-handles.ts');
	assertEquals(result.code, 0, `exit code (stderr: ${result.stderr})`);
	assert(result.stdout.includes('still running'), `stdout: ${result.stdout}`);
	assert(!result.stderr.includes('error: Uncaught'), `stderr: ${result.stderr}`);
	const event = onlyEvent(result);
	assertEquals(event.level, 'error', 'level');
	assertEquals(exceptionOf(event).value, 'kept running', 'value');
});

Deno.test('a captured error is sent when the event loop runs out of work, with a clean request', async () => {
	const result = await run('handled.ts');
	assertEquals(result.code, 0, `exit code (stderr: ${result.stderr})`);
	const event = onlyEvent(result);
	assertEquals(event.environment, 'test', 'environment');
	const request = event.request as { url: string; method: string; headers: Record<string, string> };
	assertEquals(request.method, 'POST', 'method');
	assert(!request.url.includes('secret'), `url not masked: ${request.url}`);
	assert(!JSON.stringify(request.headers).toLowerCase().includes('bearer'), 'authorization kept');
	assertEquals(exceptionOf(event).mechanism.handled, true, 'handled');
});

Deno.test('a failing server does not keep a finished script alive', async () => {
	const result = await run('retry.ts', 503);
	assertEquals(result.code, 0, `exit code (stderr: ${result.stderr})`);
	// The send at capture and one more try when the loop empties; the 30 s retry timer is unref'd.
	assertEquals(result.received.length, 2, 'attempts');
	assert(result.ms < 10_000, `took ${result.ms} ms`);
});

Deno.test('a crash in a worker is sent, then still reaches the parent, which exits 1', async () => {
	// A worker's modules (the fixture and the SDK source) need read access: the app's need, not the SDK's.
	const repository = new URL('../../', import.meta.url).pathname;
	const result = await run('worker-parent.ts', 200, [`--allow-read=${repository}`]);
	assertEquals(result.code, 1, `exit code (stderr: ${result.stderr})`);
	assert(result.stderr.includes('worker crash'), `stderr: ${result.stderr}`);
	const event = onlyEvent(result);
	assertEquals(event.level, 'fatal', 'level');
	assertEquals(exceptionOf(event).value, 'worker crash', 'value');
	const frames = exceptionOf(event).stacktrace.frames;
	assert(
		frames.every((frame) => !/^\/(?:Users|home)\/[^/]+\//.test(frame.filename ?? '')),
		`home folder in a frame: ${JSON.stringify(frames)}`,
	);
});
