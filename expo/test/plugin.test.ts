import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const require = createRequire(import.meta.url);
const plugin = require('../plugin.cjs');
const appPlugin = require('../app.plugin.js');
const xcode = require('xcode');

const FIXTURE = new URL('./fixtures/expo-58-template.pbxproj', import.meta.url);
const MARKER = '# @didisouzacosta/sentinel-expo: source map';

function parsedTemplate() {
	const path = join(tmpdir(), `sentinel-expo-${process.pid}-${Math.random()}.pbxproj`);
	writeFileSync(path, readFileSync(FIXTURE));
	const project = xcode.project(path);
	project.parseSync();
	return { project, path };
}

function bundleScript(project: {
	hash: { project: { objects: Record<string, Record<string, unknown>> } };
}) {
	const phases = project.hash.project.objects.PBXShellScriptBuildPhase ?? {};
	for (const [key, phase] of Object.entries(phases)) {
		if (key.endsWith('_comment')) continue;
		const value = phase as { name?: string; shellScript?: string };
		if (value.name?.replace(/^"|"$/g, '') === 'Bundle React Native code and images') {
			return JSON.parse(value.shellScript ?? '""') as string;
		}
	}
	throw new Error('no bundle phase');
}

describe('config plugin', () => {
	it('app.plugin.js is the plugin', () => {
		expect(appPlugin).toBe(plugin);
	});

	it('writes dsn and project to extra.sentinel, keeping other extra keys', () => {
		const config = plugin(
			{
				name: 'Demo',
				slug: 'demo',
				extra: { eas: { projectId: 'x' }, sentinel: { project: 'old' } },
			},
			{ dsn: 'https://k@sentinel.example.com/1', project: 'demo-app' },
		);
		expect(config.extra).toMatchObject({
			eas: { projectId: 'x' },
			sentinel: { dsn: 'https://k@sentinel.example.com/1', project: 'demo-app' },
		});
		expect(typeof config.mods?.ios?.xcodeproj).toBe('function');
	});

	it('without options keeps what extra.sentinel had', () => {
		const config = plugin({
			name: 'Demo',
			slug: 'demo',
			extra: { sentinel: { dsn: 'https://k@h/1' } },
		});
		expect(config.extra.sentinel).toEqual({ dsn: 'https://k@h/1' });
	});

	it('sets SOURCEMAP_FILE in the Expo 58 template bundle phase, once', () => {
		const { project, path } = parsedTemplate();
		expect(plugin.editBundlePhase(project)).toBe(1);
		expect(plugin.editBundlePhase(project)).toBe(1);
		const script = bundleScript(project);
		expect(script.startsWith(MARKER)).toBe(true);
		expect(script.split(MARKER)).toHaveLength(2);
		expect(script).toContain(
			'export SOURCEMAP_FILE="$PROJECT_DIR/build/sentinel/main.jsbundle.map"',
		);
		expect(script).toContain('react-native-xcode.sh');

		// The edited project still writes and parses, with the script intact.
		writeFileSync(path, project.writeSync());
		const again = xcode.project(path);
		again.parseSync();
		expect(bundleScript(again)).toBe(script);
	});

	it('leaves a phase it cannot read alone instead of failing prebuild', () => {
		const shellScript = '"echo \\U00e9"';
		const project = {
			hash: {
				project: {
					objects: {
						PBXShellScriptBuildPhase: {
							A: { name: '"Bundle React Native code and images"', shellScript },
						},
					},
				},
			},
		};
		expect(plugin.editBundlePhase(project)).toBe(0);
		expect(project.hash.project.objects.PBXShellScriptBuildPhase.A.shellScript).toBe(shellScript);
	});

	it('keeps an app-provided SOURCEMAP_FILE', () => {
		const script = plugin.withSourceMapExport('echo bundle\n');
		expect(script).toContain('if [[ -z "$SOURCEMAP_FILE" ]]; then');
		expect(plugin.withSourceMapExport(script)).toBe(script);
	});

	it('the path matches what the upload command reads', () => {
		expect(plugin.IOS_SOURCEMAP).toBe('ios/build/sentinel/main.jsbundle.map');
	});
});
