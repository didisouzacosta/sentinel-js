/**
 * Release naming shared by the app (`Sentinel.start`) and the upload command,
 * so a source map is always uploaded under the release the app sends. No
 * React Native import: the command runs in Node.
 */

/** The parts of the app config (`app.json` / `app.config.*`) this package reads. */
export interface AppConfigLike {
	name?: string;
	slug?: string;
	version?: string;
	ios?: { buildNumber?: string };
	android?: { versionCode?: number };
	extra?: { sentinel?: { dsn?: string; project?: string } };
}

function buildOf(config: AppConfigLike | null | undefined, os: string): string | undefined {
	const build = os === 'ios' ? config?.ios?.buildNumber : config?.android?.versionCode;
	return build === undefined || build === '' ? undefined : String(build);
}

/** `<slug>@<version>+<buildNumber|versionCode>` (no `+…` without a build number). */
export function releaseOf(
	config: AppConfigLike | null | undefined,
	os: string,
): string | undefined {
	if (!config?.slug || !config.version) return undefined;
	const build = buildOf(config, os);
	return `${config.slug}@${config.version}${build ? `+${build}` : ''}`;
}

/** The `app` context: name, version and build, nothing about the person or the device. */
export function appContext(
	config: AppConfigLike | null | undefined,
	os: string,
): Record<string, string> {
	const app: Record<string, string> = {};
	if (config?.name) app.app_name = config.name;
	if (config?.version) app.app_version = config.version;
	const build = buildOf(config, os);
	if (build) app.app_build = build;
	return app;
}
