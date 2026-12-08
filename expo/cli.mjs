// `npx sentinel-expo upload-sourcemaps` (R9): sends the source maps of the
// last native release build to Sentinel, under the release the app sends.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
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
	const out = execFileSync('npx', ['expo', 'config', '--json', '--type', 'public'], {
		cwd,
		encoding: 'utf8',
		stdio: ['ignore', 'pipe', 'inherit'],
	});
	return JSON.parse(out);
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
		const value = () => argv[++i];
		if (arg === '--platform') args.platform = value();
		else if (arg === '--release') args.release = value();
		else if (arg === '--project') args.project = value();
		else if (arg === '--url') args.url = value();
		else if (arg === '--android-variant') args.androidVariant = value();
		else if (arg === '--dry-run') args.dryRun = true;
		else throw new Error(`unknown option ${arg}`);
	}
	return args;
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
	const origin = (args.url ?? env.SENTINEL_URL ?? originOf(sentinel.dsn))?.replace(/\/+$/, '');
	const project = args.project ?? env.SENTINEL_PROJECT ?? sentinel.project;
	if (!origin) throw new Error('no Sentinel URL: set the plugin `dsn`, SENTINEL_URL or --url');
	if (!project)
		throw new Error('no project slug: set the plugin `project`, SENTINEL_PROJECT or --project');
	const token = env.SENTINEL_AUTH_TOKEN;
	if (!token && !args.dryRun)
		throw new Error('SENTINEL_AUTH_TOKEN is not set (a wst_ token with the write scope)');

	const found = mapLocations(cwd, args.androidVariant).filter(
		(map) => (!args.platform || map.platform === args.platform) && existsSync(map.file),
	);
	if (found.length === 0) {
		throw new Error(
			'no source map found: build for release first (the plugin must be in app.json; iOS writes ios/build/sentinel/main.jsbundle.map)',
		);
	}
	let sent = 0;
	for (const map of found) {
		const release = args.release ?? releaseOf(config, map.platform);
		if (!release) throw new Error('no release: set `version` in the app config or pass --release');
		const url = `${origin}/api/0/projects/sentinel/${encodeURIComponent(project)}/sourcemaps/?release=${encodeURIComponent(release)}&fileUrl=${encodeURIComponent(map.fileUrl)}`;
		if (args.dryRun) {
			log(`${map.platform}: would upload ${map.file} as ${map.fileUrl} for ${release}`);
			continue;
		}
		const response = await fetchFn(url, {
			method: 'POST',
			headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/octet-stream' },
			body: readFileSync(map.file),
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
