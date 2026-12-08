import { fileURLToPath } from 'node:url';
import { configDefaults, defineConfig } from 'vitest/config';

const local = (path: string) => fileURLToPath(new URL(path, import.meta.url));

// Node runs the unit tests and the Node runtime suite; workerd and Deno have their own runners.
export default defineConfig({
	resolve: {
		alias: [
			// The real `react-native` is Flow source; the React Native tests inject their own env.
			{ find: /^react-native$/, replacement: local('./test/support/react-native-stub.ts') },
			// The Expo package: the core's source and stand-ins for Expo's native modules.
			{
				find: /^@didisouzacosta\/sentinel\/react-native$/,
				replacement: local('./src/runtime/react-native.ts'),
			},
			{ find: /^expo-constants$/, replacement: local('./expo/test/support/expo-constants.ts') },
			{ find: /^expo-file-system$/, replacement: local('./expo/test/support/expo-file-system.ts') },
			{ find: /^\.\/dist\/release\.js$/, replacement: local('./expo/src/release.ts') },
		],
	},
	test: {
		exclude: [
			...configDefaults.exclude,
			'test/runtime/workerd.test.ts',
			'test/runtime/deno.test.ts',
		],
		testTimeout: 15_000,
	},
});
