#!/usr/bin/env node
import { parseArgs, uploadSourceMaps } from '../cli.mjs';

const usage = `Usage: sentinel-expo upload-sourcemaps [--platform ios|android] [--release <release>]
       [--project <slug>] [--url <sentinel url>] [--android-variant release] [--keep-sources] [--dry-run]

Sends the source maps of the last release build to Sentinel. The token comes from
SENTINEL_AUTH_TOKEN (a wst_ token with the write scope). The source text of
node_modules files is left out of the map unless --keep-sources.`;

try {
	const args = parseArgs(process.argv.slice(2));
	if (args.command !== 'upload-sourcemaps') {
		console.log(usage);
		process.exit(args.command === undefined || args.command === '--help' ? 0 : 1);
	}
	await uploadSourceMaps(args, { cwd: process.cwd(), env: process.env, log: console.log });
} catch (error) {
	console.error(`sentinel-expo: ${error instanceof Error ? error.message : String(error)}`);
	process.exit(1);
}
