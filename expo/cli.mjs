// `npx sentinel-expo upload-sourcemaps` (R9): sends the source maps of the
// last native release build to Sentinel, under the release the app sends.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { releaseOf } from './dist/release.js';

/** Where each platform's release build leaves its composed (Metro + Hermes) map. */
export function mapLocations(cwd, androidVariant = 'release') {
	return [
		{
			platform: 'ios',
			file: join(cwd, 'ios/build/sentinel/main.jsbundle.map'),
			fileUrl: 'main.jsbundle',
		},
		{
			platform: 'android',
			file: join(
				cwd,
				`android/app/build/generated/sourcemaps/react/${androidVariant}/index.android.bundle.map`,
			),
			fileUrl: 'index.android.bundle',
		},
	];
}

/** The public app config, as Expo resolves it (app.json or app.config.*). */
export function readAppConfig(cwd) {
	// --no-install: never fetch expo from the registry; the shell lets Windows find npx.cmd
	// (the arguments are constants).
	const out = execFileSync(
		'npx',
		['--no-install', 'expo', 'config', '--json', '--type', 'public'],
		{
			cwd,
			encoding: 'utf8',
			stdio: ['ignore', 'pipe', 'inherit'],
			shell: process.platform === 'win32',
		},
	);
	return JSON.parse(out);
}

/** Sentinel refuses maps over 5 MB (counted in UTF-16 units, like String#length). */
export const MAX_MAP_LENGTH = 5_242_880;

/**
 * The map as sent: without the source text of node_modules files and
 * without Metro's and Hermes' extension fields, which Sentinel does not
 * read. Mappings and names stay whole, so every frame still maps (vendor
 * frames without their context lines). A hello-world Expo map goes from
 * 4.3 MB to about 1.1 MB; real apps stay under Sentinel's 5 MB.
 */
export function slimMap(text) {
	const map = JSON.parse(text);
	if (Array.isArray(map.sourcesContent) && Array.isArray(map.sources)) {
		map.sourcesContent = map.sourcesContent.map((content, i) =>
			typeof map.sources[i] === 'string' && /(^|[/\\])node_modules[/\\]/.test(map.sources[i])
				? null
				: content,
		);
	}
	delete map.x_facebook_sources;
	delete map.x_hermes_function_offsets;
	return JSON.stringify(map);
}

function originOf(dsn) {
	if (typeof dsn !== 'string') return undefined;
	const match = /^(https?:\/\/)(?:[^@/]*@)?([^/]+)/.exec(dsn.trim());
	return match ? `${match[1]}${match[2]}` : undefined;
}

export function parseArgs(argv) {
	const args = { command: argv[0], platform: undefined, dryRun: false };
	for (let i = 1; i < argv.length; i++) {
		const arg = argv[i];
		const value = () => {
			const next = argv[++i];
			if (next === undefined || next.startsWith('--')) throw new Error(`${arg} needs a value`);
			return next;
		};
		if (arg === '--platform') args.platform = value();
		else if (arg === '--release') args.release = value();
		else if (arg === '--project') args.project = value();
		else if (arg === '--url') args.url = value();
		else if (arg === '--android-variant') args.androidVariant = value();
		else if (arg === '--dry-run') args.dryRun = true;
		else if (arg === '--keep-sources') args.keepSources = true;
		else throw new Error(`unknown option ${arg}`);
	}
	if (args.platform !== undefined && args.platform !== 'ios' && args.platform !== 'android') {
		throw new Error('--platform must be ios or android');
	}
	return args;
}

/** Maps built more than this apart are probably not from the same release build. */
const STALE_MAP_MS = 3_600_000;

/** The token goes only over HTTPS, or in clear text to this machine. */
export function assertSafeOrigin(origin) {
	let url;
	try {
		url = new URL(origin.trim());
	} catch {
		throw new Error(`${origin} is not a URL`);
	}
	const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
	if (url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) {
		throw new Error(`${origin} is not HTTPS: the token would travel in clear text`);
	}
}

/**
 * Uploads every map found (or only `--platform`). The token comes from
 * `SENTINEL_AUTH_TOKEN` (scope `write`), never from a flag, so it stays out
 * of shell history. Returns the number of maps sent.
 */
export async function uploadSourceMaps(args, deps) {
	const { cwd, env, log } = deps;
	const fetchFn = deps.fetch ?? globalThis.fetch;
	const config = deps.config ?? readAppConfig(cwd);
	const sentinel = config.extra?.sentinel ?? {};
	const origin = (args.url ?? env.SENTINEL_URL ?? originOf(sentinel.dsn))
		?.trim()
		.replace(/\/+$/, '');
	const project = args.project ?? env.SENTINEL_PROJECT ?? sentinel.project;
	if (!origin) throw new Error('no Sentinel URL: set the plugin `dsn`, SENTINEL_URL or --url');
	if (!project)
		throw new Error('no project slug: set the plugin `project`, SENTINEL_PROJECT or --project');
	assertSafeOrigin(origin);
	const token = env.SENTINEL_AUTH_TOKEN;
	if (!token && !args.dryRun)
		throw new Error('SENTINEL_AUTH_TOKEN is not set (a wst_ token with the write scope)');

	const found = mapLocations(cwd, args.androidVariant)
		.filter((map) => (!args.platform || map.platform === args.platform) && existsSync(map.file))
		.map((map) => ({ ...map, builtAt: statSync(map.file).mtimeMs }));
	if (found.length === 0) {
		throw new Error(
			'no source map found: build for release first (the plugin must be in app.json; iOS writes ios/build/sentinel/main.jsbundle.map)',
		);
	}
	// A map left from an earlier build would be sent under the new release: say so.
	const newest = Math.max(...found.map((map) => map.builtAt));
	for (const map of found) {
		if (newest - map.builtAt > STALE_MAP_MS) {
			log(
				`warning: the ${map.platform} map is from ${new Date(map.builtAt).toISOString()}, well before the other one: if it is from an earlier build, pass --platform`,
			);
		}
	}
	let sent = 0;
	for (const map of found) {
		const release = args.release ?? releaseOf(config, map.platform);
		if (!release) throw new Error('no release: set `version` in the app config or pass --release');
		const url = `${origin}/api/0/projects/sentinel/${encodeURIComponent(project)}/sourcemaps/?release=${encodeURIComponent(release)}&fileUrl=${encodeURIComponent(map.fileUrl)}`;
		const raw = readFileSync(map.file, 'utf8');
		let body;
		try {
			body = args.keepSources ? raw : slimMap(raw);
		} catch {
			throw new Error(`${map.platform}: ${map.file} is not a JSON source map`);
		}
		const size = `${(body.length / 1_048_576).toFixed(1)} MB`;
		if (body.length > MAX_MAP_LENGTH) {
			throw new Error(
				`${map.platform}: the map is ${size}, over Sentinel's 5 MB limit${args.keepSources ? ' (try without --keep-sources)' : ''}`,
			);
		}
		if (args.dryRun) {
			log(`${map.platform}: would upload ${map.file} (${size}) as ${map.fileUrl} for ${release}`);
			continue;
		}
		const response = await fetchFn(url, {
			method: 'POST',
			headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/octet-stream' },
			body,
			// Never re-send the token and the map to wherever a redirect points.
			redirect: 'error',
		});
		const text = await response.text();
		if (!response.ok)
			throw new Error(
				`${map.platform}: Sentinel answered ${response.status}: ${text.slice(0, 300)}`,
			);
		let result = {};
		try {
			result = JSON.parse(text) ?? {};
		} catch {
			// not JSON: report the upload without counts
		}
		log(
			`${map.platform}: uploaded ${map.fileUrl} for ${release} (${result.reprocessed ?? 0} recent events mapped again)`,
		);
		if (Array.isArray(result.evictedReleases) && result.evictedReleases.length > 0) {
			log(
				`  the project's source map quota was full: removed releases ${result.evictedReleases.join(', ')}`,
			);
		}
		sent++;
	}
	return sent;
}
