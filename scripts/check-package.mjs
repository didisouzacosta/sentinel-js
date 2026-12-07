// AC6: packs the npm tarball, installs it in a clean folder and imports each
// entry in its runtime. Run with `npm run check:package` (needs Node and Deno).
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const root = new URL('..', import.meta.url).pathname;
const work = mkdtempSync(join(tmpdir(), 'sentinel-package-'));
// Under `npm publish --dry-run` (prepublishOnly), npm passes its dry-run flag down in
// npm_config_* variables: the inner `npm pack` would then write no tarball to check.
const env = Object.fromEntries(
	Object.entries(process.env).filter(([key]) => key.toLowerCase() !== 'npm_config_dry_run'),
);
const run = (command, args, cwd = work) =>
	execFileSync(command, args, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] });

try {
	const [packed] = JSON.parse(run('npm', ['pack', '--json', '--pack-destination', work], root));
	const files = packed.files.map((file) => file.path);
	const fail = (message) => {
		throw new Error(`check:package: ${message}`);
	};
	for (const required of [
		'LICENSE',
		'README.md',
		'CHANGELOG.md',
		'package.json',
		'dist/index.js',
	]) {
		if (!files.includes(required)) fail(`${required} missing from the tarball`);
	}
	const unexpected = files.filter(
		(file) => !/^(dist\/.*\.(js|d\.ts)|LICENSE|README\.md|CHANGELOG\.md|package\.json)$/.test(file),
	);
	if (unexpected.length) fail(`unexpected files in the tarball: ${unexpected.join(', ')}`);

	writeFileSync(
		join(work, 'package.json'),
		JSON.stringify({ name: 'check', private: true, type: 'module' }),
	);
	run('npm', [
		'install',
		'--no-audit',
		'--no-fund',
		'--ignore-scripts',
		join(work, packed.filename),
	]);
	const installed = JSON.parse(
		readFileSync(join(work, 'node_modules/@didisouzacosta/sentinel/package.json'), 'utf8'),
	);
	for (const field of ['dependencies', 'optionalDependencies']) {
		if (installed[field] && Object.keys(installed[field]).length) fail(`the package has ${field}`);
	}
	// W5: React is the only peer, optional, for the /react entry alone.
	const peers = Object.keys(installed.peerDependencies ?? {});
	if (peers.join() !== 'react') fail(`unexpected peerDependencies: ${peers.join(', ')}`);
	if (installed.peerDependenciesMeta?.react?.optional !== true)
		fail('the react peer is not optional');

	// Node: the Node, Workers (web APIs only), Hono, browser and Astro entries, and the root.
	writeFileSync(
		join(work, 'node.mjs'),
		`import * as root from '@didisouzacosta/sentinel';
import { Sentinel as NodeSentinel } from '@didisouzacosta/sentinel/node';
import { withSentinel } from '@didisouzacosta/sentinel/cloudflare';
import { sentinel } from '@didisouzacosta/sentinel/hono';
// The browser entry must import without a window (server-side rendering).
import { Sentinel as BrowserSentinel } from '@didisouzacosta/sentinel/browser';
if (typeof BrowserSentinel.start !== 'function') throw new Error('browser exports');
// The Astro entry runs in astro.config (Node) and in server middleware.
import astro, { sentinelMiddleware } from '@didisouzacosta/sentinel/astro';
if (typeof astro !== 'function' || typeof sentinelMiddleware !== 'function') throw new Error('astro exports');
if (root.SDK_VERSION !== ${JSON.stringify(installed.version)}) throw new Error('SDK_VERSION');
if (typeof NodeSentinel.start !== 'function' || typeof withSentinel !== 'function' || typeof sentinel !== 'function') throw new Error('exports');
console.log('node ok');
`,
	);
	// Every entry above ran without React installed. The React entry, with React added:
	process.stdout.write(run('node', ['node.mjs']));
	run('npm', ['install', '--no-audit', '--no-fund', '--ignore-scripts', 'react@19']);
	writeFileSync(
		join(work, 'react.mjs'),
		`import { ErrorBoundary, rootErrorHandlers } from '@didisouzacosta/sentinel/react';
const handlers = rootErrorHandlers();
if (typeof ErrorBoundary !== 'function' || typeof handlers.onUncaughtError !== 'function') throw new Error('react exports');
console.log('react ok');
`,
	);
	process.stdout.write(run('node', ['react.mjs']));

	// Deno: the Deno entry from the same installed package, with no permission at all.
	writeFileSync(
		join(work, 'deno.mjs'),
		`import { Sentinel } from '@didisouzacosta/sentinel/deno';
if (typeof Sentinel.start !== 'function') throw new Error('exports');
console.log('deno ok');
`,
	);
	process.stdout.write(
		run('deno', ['run', '--no-prompt', '--node-modules-dir=manual', 'deno.mjs']),
	);
	console.log(`check:package ok (${packed.filename}, ${files.length} files, ${packed.size} bytes)`);
} finally {
	rmSync(work, { recursive: true, force: true });
}
