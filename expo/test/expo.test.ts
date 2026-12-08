import { beforeEach, describe, expect, it } from 'vitest';
import {
	appContext,
	expoOptions,
	fileStorage,
	releaseOf,
	Sentinel,
	type SentinelEvent,
} from '../src/index.ts';
import Constants from './support/expo-constants.ts';
import * as disk from './support/expo-file-system.ts';

const config = {
	name: 'Demo',
	slug: 'demo',
	version: '1.2.0',
	ios: { buildNumber: '7' },
	android: { versionCode: 12 },
	extra: { sentinel: { dsn: 'https://pub@sentinel.example.com/3' } },
};

beforeEach(() => {
	disk.disk.clear();
	disk.directories.clear();
});

describe('release and app context', () => {
	it('names the release <slug>@<version>+<build> per platform', () => {
		expect(releaseOf(config, 'ios')).toBe('demo@1.2.0+7');
		expect(releaseOf(config, 'android')).toBe('demo@1.2.0+12');
		expect(releaseOf({ slug: 'demo', version: '1.2.0' }, 'ios')).toBe('demo@1.2.0');
		expect(releaseOf({ slug: 'demo' }, 'ios')).toBeUndefined();
		expect(releaseOf(null, 'ios')).toBeUndefined();
	});

	it('app context has name, version and build only', () => {
		expect(appContext(config, 'android')).toEqual({
			app_name: 'Demo',
			app_version: '1.2.0',
			app_build: '12',
		});
		expect(appContext(null, 'ios')).toEqual({});
	});
});

describe('expoOptions', () => {
	const storage = { getItem: () => null, setItem: () => {} };

	it('fills dsn, release, environment and storage from Expo', () => {
		const options = expoOptions({}, config, 'ios', false, () => storage);
		expect(options).toMatchObject({
			dsn: 'https://pub@sentinel.example.com/3',
			release: 'demo@1.2.0+7',
			environment: 'production',
		});
		expect(options.storage).toBe(storage);
		expect(expoOptions({}, config, 'ios', true, () => storage).environment).toBe('development');
	});

	it('what the app passes wins', () => {
		const own = { getItem: () => null, setItem: () => {} };
		const options = expoOptions(
			{ dsn: 'https://k@h/9', release: 'r', environment: 'staging', storage: own },
			config,
			'ios',
			true,
			() => storage,
		);
		expect(options).toMatchObject({ dsn: 'https://k@h/9', release: 'r', environment: 'staging' });
		expect(options.storage).toBe(own);
	});

	it('storage: false keeps the queue in memory', () => {
		expect(
			expoOptions({ storage: false }, config, 'ios', false, () => storage).storage,
		).toBeUndefined();
	});

	it('without a file system the queue stays in memory', () => {
		expect(expoOptions({}, config, 'ios', false, () => undefined).storage).toBeUndefined();
	});
});

describe('fileStorage', () => {
	it('round-trips through a file named after the key, creating the directory', () => {
		const storage = fileStorage();
		expect(storage.getItem('@didisouzacosta/sentinel:queue:3')).toBeNull();
		storage.setItem('@didisouzacosta/sentinel:queue:3', '{"v":1}');
		expect(storage.getItem('@didisouzacosta/sentinel:queue:3')).toBe('{"v":1}');
		// The cache folder: kept out of iCloud and Android backups.
		expect([...disk.disk.keys()]).toEqual([
			'file:///cache/sentinel/_didisouzacosta_sentinel_queue_3.json',
		]);
	});
});

describe('Sentinel.start', () => {
	it('sends events with the Expo release, environment and app context', async () => {
		Constants.expoConfig = config;
		const events: SentinelEvent[] = [];
		try {
			expect(
				Sentinel.start({
					consent: 'notRequired',
					beforeSend(event) {
						events.push(event);
						return null;
					},
				}),
			).toBe(true);
			Sentinel.capture(new Error('boom'));
		} finally {
			await Sentinel.close(10);
			Constants.expoConfig = null;
		}
		expect(events).toHaveLength(1);
		expect(events[0]).toMatchObject({
			release: 'demo@1.2.0+7',
			environment: 'production',
			contexts: { app: { app_name: 'Demo', app_version: '1.2.0', app_build: '7' } },
		});
	});

	it('without a DSN anywhere it does not start', () => {
		Constants.expoConfig = { ...config, extra: {} };
		try {
			expect(Sentinel.start()).toBe(false);
		} finally {
			Constants.expoConfig = null;
		}
	});
});
