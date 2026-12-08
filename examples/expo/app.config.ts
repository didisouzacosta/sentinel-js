import type { ConfigContext, ExpoConfig } from 'expo/config';

// The DSN and project slug come from the environment, so no key is committed:
// SENTINEL_DSN=https://<key>@<host>/<id> SENTINEL_PROJECT=<slug> npx expo run:ios
export default ({ config }: ConfigContext): ExpoConfig => ({
	...(config as ExpoConfig),
	plugins: [
		[
			'@didisouzacosta/sentinel-expo',
			{ dsn: process.env.SENTINEL_DSN, project: process.env.SENTINEL_PROJECT ?? 'expo-example' },
		],
	],
});
