// The SDK packages are linked from this repository (file:../..). Metro must
// never read the repository root's node_modules (it has its own React Native
// for tests): imports from the linked packages then fall back to this app's
// node_modules, so React Native is loaded once.
const path = require('node:path');
const { getDefaultConfig } = require('expo/metro-config');

const config = getDefaultConfig(__dirname);
const root = path.resolve(__dirname, '../..');
const literal = (value) => value.replace(/[/\\^$*+?.()|[\]{}]/g, '\\$&');

config.watchFolders = [root];
config.resolver.nodeModulesPaths = [path.resolve(__dirname, 'node_modules')];
config.resolver.blockList = [
	...[].concat(config.resolver.blockList ?? []),
	new RegExp(`^${literal(path.join(root, 'node_modules'))}[/\\\\].*`),
	new RegExp(`^${literal(path.join(root, 'examples'))}[/\\\\](?!expo[/\\\\]).*`),
];

module.exports = config;
