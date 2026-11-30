import type { StackFrame } from '../model/event.ts';

/** Sentinel keeps at most 100 frames; the SDK sends the 100 nearest the throw. */
export const MAX_FRAMES = 100;

/** Rewrites a frame's path for grouping (e.g. relative to the working directory). */
export type FilenameNormalizer = (path: string) => string;

const NOT_IN_APP_PREFIXES = ['internal/', 'native', '<anonymous>'];
/**
 * A runtime module scheme: `node:fs`, `ext:core/…`, `deno:…`,
 * `cloudflare-internal:d1-api`, `cloudflare:workers`. Not a URL (`https://`,
 * `file://`) and not a Windows drive (`C:`), which have `//` or a single letter.
 */
const RUNTIME_SCHEME = /^[a-z][a-z0-9+.-]+:(?!\/\/)/i;

const HOME_PREFIX =
	/^(?:\/System\/Volumes\/Data)?(?:\/Users\/[^/]+|\/(?:var\/|export\/)?home\/[^/]+|\/root|\/mnt\/[a-z]\/Users\/[^/]+|[A-Za-z]:\/Users\/[^/]+)(?=\/|$)/;

/**
 * For runtimes that cannot ask for the home directory (Workers, Deno without
 * `--allow-env`): backslashes become `/`, and a path under a usual home
 * directory (`/Users/x`, `/home/x`, `/var/home/x`, `/export/home/x`, `/root`,
 * `C:/Users/x`, WSL `/mnt/c/Users/x`) starts with `~`.
 */
export function anonymizeHome(path: string): string {
	return path.replace(/\\/g, '/').replace(HOME_PREFIX, '~');
}

/**
 * A module loaded from a URL is a dependency: Deno's remote imports
 * (`https://jsr.io/@std/…`, `https://deno.land/x/…`). The runtimes this SDK
 * covers never load the app itself from a URL.
 */
const REMOTE_MODULE = /^https?:\/\//i;

/**
 * Deno's global npm cache, used without a node_modules folder:
 * `…/deno/npm/registry.npmjs.org/pkg/1.0.0/…`. The registry host (with a dot)
 * tells it from a project folder that happens to be called `deno/npm`.
 */
const DENO_NPM_CACHE = /\/deno\/npm\/[^/]+\.[^/]+\//i;

/** A frame is the app's own code unless it comes from a dependency or the runtime. */
export function isInApp(path: string | undefined): boolean {
	if (!path) return false;
	if (path.includes('/node_modules/') || path.includes('\\node_modules\\')) return false;
	if (DENO_NPM_CACHE.test(path.replace(/\\/g, '/'))) return false;
	if (REMOTE_MODULE.test(path)) return false;
	if (RUNTIME_SCHEME.test(path)) return false;
	return !NOT_IN_APP_PREFIXES.some((prefix) => path.startsWith(prefix));
}

function stripFileUrl(location: string): string {
	if (!location.startsWith('file://')) return location;
	let path: string;
	try {
		path = decodeURIComponent(new URL(location).pathname);
	} catch {
		path = location.slice('file://'.length);
	}
	// `file:///C:/app/a.mjs` → `C:/app/a.mjs`
	return /^\/[A-Za-z]:\//.test(path) ? path.slice(1) : path;
}

const LOCATION = /^(.*?):(\d+)(?::(\d+))?$/;

/** Parses one V8 line (`at fn (file:1:2)`, `at file:1:2`, `at async fn (…)`, eval forms). */
function parseLine(line: string, normalize: FilenameNormalizer): StackFrame | null {
	const trimmed = line.trim();
	if (!trimmed.startsWith('at ')) return null;
	let rest = trimmed.slice(3);
	if (rest.startsWith('async ')) rest = rest.slice(6);

	let fn: string | undefined;
	let location = rest;
	const open = rest.indexOf(' (');
	if (open !== -1 && rest.endsWith(')')) {
		fn = rest.slice(0, open);
		location = rest.slice(open + 2, -1);
	}
	// `eval at outer (file:1:2), <anonymous>:3:4`: the code that ran is the last location.
	if (location.startsWith('eval at ')) {
		const comma = location.lastIndexOf(', ');
		location = comma === -1 ? location : location.slice(comma + 2);
	}

	const match = LOCATION.exec(location);
	if (!match) {
		// No `file:line`: `Array.map (<anonymous>)`, `Promise.all (index 0)`, `(native)`.
		// Without a function either, the line is not a frame (e.g. a message line "at least…").
		if (!fn) return null;
		const frame: StackFrame = { function: fn, in_app: false };
		if (location === '<anonymous>' || location === 'native') frame.filename = location;
		return frame;
	}
	const frame: StackFrame = {};
	if (fn) frame.function = fn;
	const path = stripFileUrl(match[1] ?? '');
	// Only the normalized path is sent: the absolute one can carry a home directory (D7).
	if (path) frame.filename = normalize(path);
	frame.lineno = Number(match[2]);
	if (match[3] !== undefined) frame.colno = Number(match[3]);
	frame.in_app = isInApp(path);
	return frame;
}

/**
 * Turns a V8 `Error.stack` (Node, Deno, Workers) into frames in Sentry order:
 * caller first, the throwing frame last. Lines that are not frames (the
 * message, multi-line messages) are skipped.
 */
export function parseStack(
	stack: string | undefined,
	normalize: FilenameNormalizer = (path) => path,
): StackFrame[] {
	if (!stack) return [];
	const frames: StackFrame[] = [];
	for (const line of stack.split('\n')) {
		const frame = parseLine(line, normalize);
		if (frame) frames.push(frame);
	}
	frames.reverse();
	return frames.length > MAX_FRAMES ? frames.slice(-MAX_FRAMES) : frames;
}
