// Gzip size of the /browser entry as an app bundles it (minified, tree-shaken).
// Fails above the limit so a change that bloats the browser SDK is noticed.
import { gzipSync } from 'node:zlib';
import { build } from 'esbuild';

const LIMIT_BYTES = 8 * 1024;

const result = await build({
	entryPoints: ['src/runtime/browser.ts'],
	bundle: true,
	minify: true,
	format: 'esm',
	platform: 'browser',
	target: 'es2022',
	write: false,
	logLevel: 'silent',
});
const code = result.outputFiles[0]?.contents ?? new Uint8Array();
const gzipped = gzipSync(code, { level: 9 }).length;
const kb = (n) => `${(n / 1024).toFixed(2)} KiB`;
console.log(
	`@didisouzacosta/sentinel/browser: ${kb(code.length)} minified, ${kb(gzipped)} gzip (limit ${kb(LIMIT_BYTES)})`,
);
if (gzipped > LIMIT_BYTES) {
	console.error(`Over the limit by ${gzipped - LIMIT_BYTES} bytes.`);
	process.exit(1);
}
