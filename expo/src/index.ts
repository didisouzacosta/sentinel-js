import {
	type ReactNativeOptions,
	Sentinel as ReactNativeSentinel,
	type ReactNativeStorage,
	type SentinelApi,
} from '@didisouzacosta/sentinel/react-native';
import Constants from 'expo-constants';
import { Directory, File, Paths } from 'expo-file-system';
import { Platform } from 'react-native';
import { type AppConfigLike, appContext, releaseOf } from './release.ts';

export interface ExpoOptions extends Omit<ReactNativeOptions, 'dsn' | 'storage'> {
	/** Default: `extra.sentinel.dsn`, which the config plugin writes from its `dsn` option. */
	dsn?: string | undefined;
	/** Default: a file in the app's cache folder. `false`: the queue lives in memory only. */
	storage?: ReactNativeStorage | false | undefined;
}

export interface ExpoSentinelApi extends Omit<SentinelApi<ReactNativeOptions>, 'start'> {
	/**
	 * Starts the SDK with Expo's defaults (R8): the DSN from the config
	 * plugin, `release` `<slug>@<version>+<build>`, a file for storage,
	 * `environment` `development` under `__DEV__`. Anything passed wins.
	 */
	start(options?: ExpoOptions): boolean;
}

/**
 * The queue in a file under the app's cache folder, written synchronously: a
 * fatal error is on disk before React Native ends the app (R8). The cache
 * folder is left out of iCloud and Android backups, so event payloads never
 * reach them (the system may clear it under storage pressure).
 */
export function fileStorage(
	directory: Directory = new Directory(Paths.cache, 'sentinel'),
): ReactNativeStorage {
	const fileFor = (key: string) =>
		new File(directory, `${key.replace(/[^a-zA-Z0-9._-]/g, '_')}.json`);
	return {
		getItem(key) {
			const file = fileFor(key);
			return file.exists ? file.textSync() : null;
		},
		setItem(key, value) {
			if (!directory.exists) directory.create({ intermediates: true, idempotent: true });
			fileFor(key).writeSync(value);
		},
	};
}

declare const __DEV__: boolean | undefined;

/** The options `start` passes on: Expo's defaults under what the app gave. */
export function expoOptions(
	options: ExpoOptions,
	config: AppConfigLike | null | undefined,
	os: string,
	dev: boolean,
	storage: () => ReactNativeStorage | undefined,
): ReactNativeOptions {
	const { storage: chosen, ...rest } = options;
	const merged: ReactNativeOptions = { ...rest, dsn: options.dsn ?? config?.extra?.sentinel?.dsn };
	if (merged.release === undefined) {
		const release = releaseOf(config, os);
		if (release) merged.release = release;
	}
	if (merged.environment === undefined) merged.environment = dev ? 'development' : 'production';
	if (chosen) merged.storage = chosen;
	else if (chosen === undefined) {
		const fallback = storage();
		if (fallback) merged.storage = fallback;
	}
	return merged;
}

function appConfig(): AppConfigLike | null {
	try {
		return (Constants.expoConfig as AppConfigLike | null) ?? null;
	} catch {
		return null;
	}
}

function defaultStorage(): ReactNativeStorage | undefined {
	try {
		return fileStorage();
	} catch {
		return undefined; // no file system module: the queue stays in memory
	}
}

/**
 * The SDK for Expo apps. `Sentinel.start()` once, at the top of the app's
 * entry file (`app/_layout.tsx` with Expo Router). Nothing is sent before
 * `Sentinel.grantConsent()` unless `consent: 'notRequired'` (W6).
 */
export const Sentinel: ExpoSentinelApi = {
	...ReactNativeSentinel,
	start(options = {}) {
		const config = appConfig();
		const started = ReactNativeSentinel.start(
			expoOptions(
				options,
				config,
				Platform.OS,
				typeof __DEV__ !== 'undefined' && __DEV__ === true,
				defaultStorage,
			),
		);
		if (started) {
			const app = appContext(config, Platform.OS);
			if (Object.keys(app).length > 0) ReactNativeSentinel.setContext('app', app);
		}
		return started;
	},
};

export type {
	CaptureContext,
	Level,
	ReactNativeOptions,
	ReactNativeStorage,
	SentinelEvent,
} from '@didisouzacosta/sentinel/react-native';
export { type AppConfigLike, appContext, releaseOf } from './release.ts';
