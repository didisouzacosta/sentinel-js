// Config plugin for @didisouzacosta/sentinel-expo (R9). CommonJS: Expo loads
// `app.plugin.js` with require().
const { withXcodeProject } = require('expo/config-plugins');

const PHASE = 'Bundle React Native code and images';
const MARKER = '# @didisouzacosta/sentinel-expo: source map';
/** Where the iOS build writes the composed (Metro + Hermes) map; `upload-sourcemaps` reads it. */
const IOS_SOURCEMAP = 'ios/build/sentinel/main.jsbundle.map';

/**
 * The bundle phase script with `SOURCEMAP_FILE` set, so React Native's
 * `react-native-xcode.sh` writes the composed map. Idempotent; an app that
 * already sets `SOURCEMAP_FILE` keeps its own path.
 */
function withSourceMapExport(script) {
	if (typeof script !== 'string' || script.includes(MARKER)) return script;
	const lines = [
		MARKER,
		'if [[ -z "$SOURCEMAP_FILE" ]]; then',
		'  mkdir -p "$PROJECT_DIR/build/sentinel"',
		'  export SOURCEMAP_FILE="$PROJECT_DIR/build/sentinel/main.jsbundle.map"',
		'fi',
		'',
	];
	return `${lines.join('\n')}${script}`;
}

/** Xcode stores the script as a quoted string with escapes; edit it unquoted. */
function editQuoted(quoted, edit) {
	if (typeof quoted !== 'string') return undefined;
	let raw;
	try {
		raw = JSON.parse(quoted);
	} catch {
		return undefined; // an escape JSON does not know (`\\U…`): leave the phase alone
	}
	return typeof raw === 'string' ? JSON.stringify(edit(raw)) : undefined;
}

/** Edits the bundle phase of a parsed Xcode project (the `xcode` package); returns how many phases matched. */
function editBundlePhase(project) {
	const phases = project.hash.project.objects.PBXShellScriptBuildPhase ?? {};
	let matched = 0;
	for (const [key, phase] of Object.entries(phases)) {
		if (key.endsWith('_comment') || !phase || typeof phase !== 'object') continue;
		const name = typeof phase.name === 'string' ? phase.name.replace(/^"|"$/g, '') : '';
		if (name !== PHASE) continue;
		const edited = editQuoted(phase.shellScript, withSourceMapExport);
		if (edited === undefined) continue;
		phase.shellScript = edited;
		matched++;
	}
	return matched;
}

function withSentinelIos(config) {
	return withXcodeProject(config, (mod) => {
		if (editBundlePhase(mod.modResults) === 0) {
			console.warn(
				`@didisouzacosta/sentinel-expo: no "${PHASE}" build phase it could edit; iOS source maps are not written (set SOURCEMAP_FILE yourself)`,
			);
		}
		return mod;
	});
}

/**
 * `plugins: [['@didisouzacosta/sentinel-expo', { dsn, project }]]`:
 * - `extra.sentinel` gets `dsn` (read by `Sentinel.start()`) and `project`
 *   (the Sentinel project slug, read by `npx sentinel-expo upload-sourcemaps`);
 * - the iOS release build writes the composed source map to
 *   `ios/build/sentinel/main.jsbundle.map`. Android writes its own to
 *   `android/app/build/generated/sourcemaps/react/release/index.android.bundle.map`.
 */
function withSentinel(config, props = {}) {
	const sentinel = { ...(config.extra?.sentinel ?? {}) };
	if (typeof props.dsn === 'string' && props.dsn) sentinel.dsn = props.dsn;
	if (typeof props.project === 'string' && props.project) sentinel.project = props.project;
	config.extra = { ...(config.extra ?? {}), sentinel };
	return withSentinelIos(config);
}

module.exports = withSentinel;
module.exports.withSourceMapExport = withSourceMapExport;
module.exports.editBundlePhase = editBundlePhase;
module.exports.IOS_SOURCEMAP = IOS_SOURCEMAP;
