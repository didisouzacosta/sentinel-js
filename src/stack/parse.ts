import type { StackFrame } from '../model/event.ts';

/** Sentinel keeps at most 100 frames; the SDK sends the 100 nearest the throw. */
export const MAX_FRAMES = 100;

/** Rewrites a frame's path for grouping (e.g. relative to the working directory). */
export type FilenameNormalizer = (path: string) => string;

/** Decides whether a frame's raw path (before normalizing) is the app's own code. */
export type InAppRule = (path: string | undefined) => boolean;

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
function parseLine(
	line: string,
	normalize: FilenameNormalizer,
	inApp: InAppRule,
): StackFrame | null {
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
	// Hermes bytecode (React Native release builds): `at fn (address at /…/main.jsbundle:1:1234)`.
	if (location.startsWith('address at ')) location = location.slice('address at '.length);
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
	frame.in_app = inApp(path);
	return frame;
}

/** A Gecko/JavaScriptCore location without a function: a bare URL with a line. */
const BARE_LOCATION = /^[a-z][a-z0-9+.-]*:\/\/\S+:\d+(?::\d+)?$/i;
/** Locations in Firefox and Safari stacks are URLs (`https://`, `moz-extension://`, `blob:`). */
const URL_LOCATION = /^(?:[a-z][a-z0-9+.-]*:\/\/|blob:)/i;
/** Firefox's eval location: `https://x/app.js line 12 > eval:1:5`. */
const GECKO_EVAL = /^(.*?) line (\d+) > (?:eval|Function)/;

function geckoLocationFrame(
	frame: StackFrame,
	location: string,
	normalize: FilenameNormalizer,
	inApp: InAppRule,
): StackFrame | null {
	if (location === '[native code]') return { ...frame, filename: location, in_app: false };
	// Anything else must be a URL, so a message line such as "user bob@example.com:8080" is no frame.
	if (!URL_LOCATION.test(location)) return null;
	const evaluated = GECKO_EVAL.exec(location);
	if (evaluated) {
		const path = evaluated[1] ?? '';
		if (path) frame.filename = normalize(path);
		frame.lineno = Number(evaluated[2]);
		frame.in_app = inApp(path);
		return frame;
	}
	const match = LOCATION.exec(location);
	if (!match) return null;
	const path = stripFileUrl(match[1] ?? '');
	if (path) frame.filename = normalize(path);
	frame.lineno = Number(match[2]);
	if (match[3] !== undefined) frame.colno = Number(match[3]);
	frame.in_app = inApp(path);
	return frame;
}

/**
 * Parses one Firefox or Safari line: `fn@url:1:2`, `@url:1:2`,
 * `async*fn@url:1:2`, `fn/<@url:1:2`, `global code@url:1:2`, `fn@[native
 * code]`, `[native code]`, a bare `url:1:2`, and Firefox's eval form. Lines
 * whose location is not a URL are not frames.
 */
function parseGeckoLine(
	line: string,
	normalize: FilenameNormalizer,
	inApp: InAppRule,
): StackFrame | null {
	const trimmed = line.trim();
	if (!trimmed) return null;
	// Whole-line forms first: a bare URL may itself contain `@` (`/npm/pkg@1.2.3/x.js`).
	if (trimmed === '[native code]' || BARE_LOCATION.test(trimmed)) {
		return geckoLocationFrame({}, trimmed, normalize, inApp);
	}
	const at = trimmed.indexOf('@');
	if (at === -1) return null;
	let fn = trimmed.slice(0, at);
	if (fn.startsWith('async*')) fn = fn.slice('async*'.length);
	return geckoLocationFrame(fn ? { function: fn } : {}, trimmed.slice(at + 1), normalize, inApp);
}

/**
 * Turns an `Error.stack` into frames in Sentry order: caller first, the
 * throwing frame last. V8 (Node, Deno, Workers, Chrome, Edge) when any line
 * starts with `at `; otherwise Firefox/Safari. Lines that are not frames (the
 * message, multi-line messages) are skipped.
 */
export function parseStack(
	stack: string | undefined,
	normalize: FilenameNormalizer = (path) => path,
	inApp: InAppRule = isInApp,
): StackFrame[] {
	if (!stack) return [];
	const lines = stack.split('\n');
	const v8 = lines.some((line) => line.trimStart().startsWith('at '));
	const frames: StackFrame[] = [];
	for (const line of lines) {
		const frame = v8 ? parseLine(line, normalize, inApp) : parseGeckoLine(line, normalize, inApp);
		if (frame) frames.push(frame);
	}
	frames.reverse();
	return frames.length > MAX_FRAMES ? frames.slice(-MAX_FRAMES) : frames;
}
