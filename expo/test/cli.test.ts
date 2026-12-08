import { mkdirSync, mkdtempSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
	assertSafeOrigin,
	MAX_MAP_LENGTH,
	mapLocations,
	parseArgs,
	slimMap,
	uploadSourceMaps,
} from '../cli.mjs';

const config = {
	name: 'Demo',
	slug: 'demo',
	version: '1.2.0',
	ios: { buildNumber: '7' },
	android: { versionCode: 12 },
	extra: { sentinel: { dsn: 'https://pub@sentinel.example.com/3', project: 'demo-app' } },
};

function appWithMaps(platforms: Array<'ios' | 'android'>) {
	const cwd = mkdtempSync(join(tmpdir(), 'sentinel-expo-'));
	for (const map of mapLocations(cwd)) {
		if (!platforms.includes(map.platform as 'ios' | 'android')) continue;
		mkdirSync(dirname(map.file), { recursive: true });
		writeFileSync(map.file, JSON.stringify({ version: 3, platform: map.platform }));
	}
	return cwd;
}

function fakeFetch(answer: { status?: number; body?: string } = {}) {
	const calls: Array<{ url: string; init: RequestInit }> = [];
	const fetch = async (url: string, init: RequestInit) => {
		calls.push({ url, init });
		return new Response(answer.body ?? JSON.stringify({ reprocessed: 2 }), {
			status: answer.status ?? 200,
		});
	};
	return { calls, fetch };
}

describe('upload-sourcemaps', () => {
	it('sends each platform map under its own release, with the token from the environment', async () => {
		const cwd = appWithMaps(['ios', 'android']);
		const { calls, fetch } = fakeFetch();
		const logs: string[] = [];
		const sent = await uploadSourceMaps(parseArgs(['upload-sourcemaps']), {
			cwd,
			env: { SENTINEL_AUTH_TOKEN: 'wst_test' },
			log: (line: string) => logs.push(line),
			fetch,
			config,
		});
		expect(sent).toBe(2);
		expect(calls.map((call) => call.url)).toEqual([
			'https://sentinel.example.com/api/0/projects/sentinel/demo-app/sourcemaps/?release=demo%401.2.0%2B7&fileUrl=main.jsbundle',
			'https://sentinel.example.com/api/0/projects/sentinel/demo-app/sourcemaps/?release=demo%401.2.0%2B12&fileUrl=index.android.bundle',
		]);
		const headers = calls[0]?.init.headers as Record<string, string>;
		expect(headers.Authorization).toBe('Bearer wst_test');
		expect(headers['Content-Type']).toBe('application/octet-stream');
		expect(JSON.parse(String(calls[0]?.init.body))).toEqual({ version: 3, platform: 'ios' });
		expect(calls[0]?.init.body).toBeTypeOf('string');
		expect(logs[0]).toContain('2 recent events mapped again');
	});

	it('--platform, --release, --project and --url win', async () => {
		const cwd = appWithMaps(['ios', 'android']);
		const { calls, fetch } = fakeFetch();
		await uploadSourceMaps(
			parseArgs([
				'upload-sourcemaps',
				'--platform',
				'android',
				'--release',
				'r1',
				'--project',
				'other',
				'--url',
				'http://localhost:8787/',
			]),
			{ cwd, env: { SENTINEL_AUTH_TOKEN: 'wst_test' }, log: () => {}, fetch, config },
		);
		expect(calls.map((call) => call.url)).toEqual([
			'http://localhost:8787/api/0/projects/sentinel/other/sourcemaps/?release=r1&fileUrl=index.android.bundle',
		]);
	});

	it('refuses without a token, and never takes one from a flag', async () => {
		const cwd = appWithMaps(['ios']);
		await expect(
			uploadSourceMaps(parseArgs(['upload-sourcemaps']), { cwd, env: {}, log: () => {}, config }),
		).rejects.toThrow(/SENTINEL_AUTH_TOKEN/);
		expect(() => parseArgs(['upload-sourcemaps', '--token', 'x'])).toThrow(/unknown option/);
	});

	it('refuses bad flags and a token over plain HTTP', async () => {
		expect(() => parseArgs(['upload-sourcemaps', '--platform', 'web'])).toThrow(/ios or android/);
		expect(() => parseArgs(['upload-sourcemaps', '--release'])).toThrow(/needs a value/);
		expect(() => parseArgs(['upload-sourcemaps', '--project', '--dry-run'])).toThrow(
			/needs a value/,
		);
		await expect(
			uploadSourceMaps(parseArgs(['upload-sourcemaps', '--url', 'http://sentinel.example.com']), {
				cwd: appWithMaps(['ios']),
				env: { SENTINEL_AUTH_TOKEN: 'wst_test' },
				log: () => {},
				config,
			}),
		).rejects.toThrow(/not HTTPS/);
		for (const url of ['HTTP://sentinel.example.com', ' http://sentinel.example.com', 'ftp://x']) {
			expect(() => assertSafeOrigin(url), url).toThrow(/not HTTPS/);
		}
		for (const url of ['https://sentinel.example.com', 'http://localhost:8787', 'http://[::1]:1']) {
			expect(() => assertSafeOrigin(url), url).not.toThrow();
		}
	});

	it('--dry-run sends nothing and needs no token', async () => {
		const cwd = appWithMaps(['ios']);
		const { calls, fetch } = fakeFetch();
		const logs: string[] = [];
		const sent = await uploadSourceMaps(parseArgs(['upload-sourcemaps', '--dry-run']), {
			cwd,
			env: {},
			log: (line: string) => logs.push(line),
			fetch,
			config,
		});
		expect(sent).toBe(0);
		expect(calls).toHaveLength(0);
		expect(logs[0]).toContain('would upload');
	});

	it('warns when one map is much older than the other', async () => {
		const cwd = appWithMaps(['ios', 'android']);
		const ios = mapLocations(cwd).find((map) => map.platform === 'ios');
		const dayAgo = new Date(Date.now() - 86_400_000);
		utimesSync(ios?.file ?? '', dayAgo, dayAgo);
		const logs: string[] = [];
		await uploadSourceMaps(parseArgs(['upload-sourcemaps', '--dry-run']), {
			cwd,
			env: {},
			log: (line: string) => logs.push(line),
			config,
		});
		expect(logs[0]).toMatch(/warning: the ios map is from .* pass --platform/);
		expect(logs.filter((line) => line.startsWith('warning'))).toHaveLength(1);
	});

	it('explains a missing map, project or server error', async () => {
		const env = { SENTINEL_AUTH_TOKEN: 'wst_test' };
		await expect(
			uploadSourceMaps(parseArgs(['upload-sourcemaps']), {
				cwd: appWithMaps([]),
				env,
				log: () => {},
				config,
			}),
		).rejects.toThrow(/no source map found/);
		await expect(
			uploadSourceMaps(parseArgs(['upload-sourcemaps']), {
				cwd: appWithMaps(['ios']),
				env,
				log: () => {},
				config: { ...config, extra: { sentinel: { dsn: config.extra.sentinel.dsn } } },
			}),
		).rejects.toThrow(/no project slug/);
		const { fetch } = fakeFetch({ status: 403, body: '{"detail":"insufficient scope"}' });
		await expect(
			uploadSourceMaps(parseArgs(['upload-sourcemaps']), {
				cwd: appWithMaps(['ios']),
				env,
				log: () => {},
				fetch,
				config,
			}),
		).rejects.toThrow(/403: \{"detail":"insufficient scope"\}/);
	});

	it('reports releases removed by a full quota', async () => {
		const { fetch } = fakeFetch({
			body: JSON.stringify({ reprocessed: 0, evictedReleases: ['demo@1.0.0+1'] }),
		});
		const logs: string[] = [];
		await uploadSourceMaps(parseArgs(['upload-sourcemaps']), {
			cwd: appWithMaps(['ios']),
			env: { SENTINEL_AUTH_TOKEN: 'wst_test' },
			log: (line: string) => logs.push(line),
			fetch,
			config,
		});
		expect(logs.join('\n')).toContain('removed releases demo@1.0.0+1');
	});

	it('slims the map: no vendor source text, no Metro/Hermes extensions, mappings intact', () => {
		const map = {
			version: 3,
			sources: ['/App.tsx', '/node_modules/react-native/index.js', 'C:\\app\\node_modules\\x.js'],
			sourcesContent: ['app code', 'vendor code', 'windows vendor'],
			names: ['a'],
			mappings: 'AAAA',
			ignoreList: [1],
			x_facebook_sources: [[null]],
			x_hermes_function_offsets: { 0: [0] },
		};
		expect(JSON.parse(slimMap(JSON.stringify(map)))).toEqual({
			version: 3,
			sources: map.sources,
			sourcesContent: ['app code', null, null],
			names: ['a'],
			mappings: 'AAAA',
			ignoreList: [1],
		});
	});

	it('refuses a map over 5 MB before sending, and --keep-sources sends it whole', async () => {
		const cwd = appWithMaps(['ios']);
		const [ios] = mapLocations(cwd);
		const vendor = 'v'.repeat(MAX_MAP_LENGTH);
		writeFileSync(
			ios?.file ?? '',
			JSON.stringify({
				version: 3,
				sources: ['/node_modules/big.js'],
				sourcesContent: [vendor],
				mappings: '',
			}),
		);
		const { calls, fetch } = fakeFetch();
		const env = { SENTINEL_AUTH_TOKEN: 'wst_test' };
		// Slimmed, it fits.
		await uploadSourceMaps(parseArgs(['upload-sourcemaps']), {
			cwd,
			env,
			log: () => {},
			fetch,
			config,
		});
		expect(String(calls[0]?.init.body)).not.toContain('vvvv');
		await expect(
			uploadSourceMaps(parseArgs(['upload-sourcemaps', '--keep-sources']), {
				cwd,
				env,
				log: () => {},
				fetch,
				config,
			}),
		).rejects.toThrow(/over Sentinel's 5 MB limit/);
		expect(calls).toHaveLength(1);
	});
});
