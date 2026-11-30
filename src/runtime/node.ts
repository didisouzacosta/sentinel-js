import { homedir } from 'node:os';
import process from 'node:process';
import {
	createSentinel,
	type RuntimeAdapter,
	type RuntimeHooks,
	type SentinelApi,
} from '../core/sentinel.ts';
import type { FilenameNormalizer } from '../stack/parse.ts';

/** How long an exiting process waits for its events to be sent (R9). */
export const EXIT_FLUSH_MS = 2000;

/** `--unhandled-rejections` modes in which Node does not turn a rejection into a crash. */
const NON_FATAL_REJECTION_MODES = new Set(['warn', 'none', 'warn-with-error-code']);

/** `--unhandled-rejections=<mode>` or `--unhandled-rejections <mode>`, from the flags or NODE_OPTIONS. */
export function rejectionMode(flags: string[]): string | undefined {
	let mode: string | undefined;
	for (const [index, flag] of flags.entries()) {
		const inline = /^--unhandled-rejections=(.+)$/.exec(flag);
		if (inline) mode = inline[1];
		else if (flag === '--unhandled-rejections') mode = flags[index + 1];
	}
	return mode;
}

function nodeFlags(): string[] {
	return [...process.execArgv, ...(process.env.NODE_OPTIONS ?? '').split(/\s+/).filter(Boolean)];
}

/**
 * Paths become stable and anonymous before they leave the process (D7):
 * backslashes become `/`; paths under the working directory become relative;
 * paths under the home directory start with `~`. Windows compares
 * case-insensitively.
 */
export function pathNormalizer(cwd: string, home: string, windows: boolean): FilenameNormalizer {
	const slashes = (path: string) => path.replace(/\\/g, '/');
	const trim = (path: string) => slashes(path).replace(/\/+$/, '');
	const key = (path: string) => (windows ? path.toLowerCase() : path);
	const cwdPrefix = cwd ? `${trim(cwd)}/` : '';
	const homeDir = home ? trim(home) : '';
	return (raw) => {
		const path = slashes(raw);
		if (cwdPrefix && key(path).startsWith(key(cwdPrefix))) return path.slice(cwdPrefix.length);
		if (homeDir && (key(path) === key(homeDir) || key(path).startsWith(key(`${homeDir}/`)))) {
			return `~${path.slice(homeDir.length)}`;
		}
		return path;
	};
}

function safe(read: () => string): string {
	try {
		return read();
	} catch {
		return '';
	}
}

function printUnhandled(error: unknown): void {
	try {
		console.error(error);
	} catch {
		// stderr closed
	}
}

/**
 * Node hooks (R9):
 * - `uncaughtException` captures crashes, including rejections that Node's
 *   default mode turns into crashes. After a flush of up to 2 s the process
 *   exits with code 1 like Node does, unless the app has its own listener.
 * - With `--unhandled-rejections=warn|warn-with-error-code|none`, rejections
 *   are captured (level `error`) from `unhandledRejection` and the process
 *   keeps running, with Node's warning and exit code reproduced. In the
 *   default mode that event is not listened to, so Node still crashes on them.
 * - `beforeExit` flushes once; `SIGTERM` flushes, then re-raises the signal
 *   when the app has no SIGTERM listener of its own.
 */
function install(hooks: RuntimeHooks): () => void {
	const mode = rejectionMode(nodeFlags());
	let exiting = false;
	let flushedBeforeExit = false;

	const exitAfterFlush = (error: unknown) => {
		if (exiting) return;
		exiting = true;
		// Printed first: if the process is killed during the flush, the error is still in the logs.
		printUnhandled(error);
		void hooks.flush(EXIT_FLUSH_MS).finally(() => {
			process.exit(1);
		});
	};

	const onUncaught = (error: unknown, origin: string) => {
		hooks.captureUnhandled(
			error,
			origin === 'unhandledRejection' ? 'onunhandledrejection' : 'onuncaughtexception',
		);
		if (process.listenerCount('uncaughtException') > 1) return;
		exitAfterFlush(error);
	};

	// Only for the non-fatal modes. Listening suppresses Node's own warning and
	// exit code, so they are reproduced here.
	const onRejection = (reason: unknown) => {
		hooks.captureUnhandled(reason, 'onunhandledrejection', 'error');
		if (mode === 'none') return;
		try {
			process.emitWarning(
				reason instanceof Error ? reason : `Unhandled promise rejection: ${String(reason)}`,
				'UnhandledPromiseRejectionWarning',
			);
		} catch {
			// String(reason) can throw for exotic values
		}
		if (mode === 'warn-with-error-code' && process.exitCode === undefined) process.exitCode = 1;
	};

	const onBeforeExit = () => {
		if (flushedBeforeExit) return;
		flushedBeforeExit = true;
		void hooks.flush(EXIT_FLUSH_MS);
	};

	const onSigterm = () => {
		void hooks.flush(EXIT_FLUSH_MS).finally(() => {
			if (process.listenerCount('SIGTERM') > 1) return;
			process.removeListener('SIGTERM', onSigterm);
			process.kill(process.pid, 'SIGTERM');
		});
	};

	const listenRejections = NON_FATAL_REJECTION_MODES.has(mode ?? '');
	process.on('uncaughtException', onUncaught);
	if (listenRejections) process.on('unhandledRejection', onRejection);
	process.on('beforeExit', onBeforeExit);
	process.on('SIGTERM', onSigterm);

	return () => {
		process.removeListener('uncaughtException', onUncaught);
		process.removeListener('unhandledRejection', onRejection);
		process.removeListener('beforeExit', onBeforeExit);
		process.removeListener('SIGTERM', onSigterm);
	};
}

export const nodeAdapter: RuntimeAdapter = {
	platform: 'node',
	contexts: () => ({
		runtime: { name: 'node', version: process.versions.node },
		os: { name: process.platform },
	}),
	normalizeFilename: pathNormalizer(
		safe(() => process.cwd()),
		safe(() => homedir()),
		process.platform === 'win32',
	),
	install,
};

/** The SDK for Node 22+. `Sentinel.start({ dsn })` once at startup. */
export const Sentinel: SentinelApi = createSentinel(nodeAdapter);

export type { CaptureContext, Level, SentinelApi, SentinelOptions } from '../core/sentinel.ts';
export type { SentinelEvent } from '../model/event.ts';
