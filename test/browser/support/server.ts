import { readFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { extname, join, normalize } from 'node:path';

const ROOT = join(import.meta.dirname, '..', '..', '..');
const TYPES: Record<string, string> = {
	'.html': 'text/html; charset=utf-8',
	'.js': 'text/javascript; charset=utf-8',
};

/** One request that reached the fake ingestion. */
export interface Received {
	method: string;
	path: string;
	headers: IncomingMessage['headers'];
	body: string;
}

export interface Servers {
	/** Serves the test pages and dist/ (the app's origin). */
	pageOrigin: string;
	/** The fake Sentinel ingestion, on another origin (CORS as in Sentinel: `*`). */
	ingestOrigin: string;
	dsn: string;
	received: Received[];
	/** The next `count` envelopes get a 503 (network backoff). */
	failNext(count: number): void;
	reset(): void;
	close(): Promise<void>;
}

function listen(server: Server): Promise<string> {
	return new Promise((resolve) => {
		server.listen(0, '127.0.0.1', () => {
			const { port } = server.address() as AddressInfo;
			resolve(`http://127.0.0.1:${port}`);
		});
	});
}

function readBody(req: IncomingMessage): Promise<string> {
	return new Promise((resolve, reject) => {
		const chunks: Buffer[] = [];
		req.on('data', (chunk: Buffer) => chunks.push(chunk));
		req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
		req.on('error', reject);
	});
}

async function servePage(req: IncomingMessage, res: ServerResponse): Promise<void> {
	const path = new URL(req.url ?? '/', 'http://x').pathname;
	if (path === '/ok') return void res.writeHead(200, { 'content-type': 'text/plain' }).end('ok');
	if (path === '/broken') return void res.writeHead(500).end('broken');
	const file = normalize(join(ROOT, 'test/browser', path === '/' ? 'pages/index.html' : path));
	const fromDist = path.startsWith('/dist/') ? normalize(join(ROOT, path)) : null;
	const target = fromDist ?? file;
	if (!target.startsWith(ROOT)) return void res.writeHead(403).end();
	try {
		const body = await readFile(target);
		res.writeHead(200, { 'content-type': TYPES[extname(target)] ?? 'application/octet-stream' });
		res.end(body);
	} catch {
		res.writeHead(404).end('not found');
	}
}

export async function startServers(): Promise<Servers> {
	const received: Received[] = [];
	let failures = 0;

	const pages = createServer((req, res) => {
		void servePage(req, res);
	});
	const ingest = createServer(async (req, res) => {
		const path = new URL(req.url ?? '/', 'http://x').pathname;
		const body = await readBody(req);
		if (path === '/opaque.js') {
			// A cross-origin script loaded without `crossorigin`: the page sees only "Script error.".
			res.writeHead(200, { 'content-type': 'text/javascript' });
			return void res.end('setTimeout(() => { throw new Error("hidden detail"); }, 0);');
		}
		received.push({ method: req.method ?? '', path, headers: req.headers, body });
		const cors = { 'access-control-allow-origin': '*' };
		if (req.method === 'OPTIONS') return void res.writeHead(204, cors).end();
		if (failures > 0) {
			failures--;
			return void res.writeHead(503, cors).end();
		}
		res.writeHead(200, { ...cors, 'content-type': 'application/json' }).end('{}');
	});

	const [pageOrigin, ingestOrigin] = await Promise.all([listen(pages), listen(ingest)]);
	return {
		pageOrigin,
		ingestOrigin,
		dsn: `${ingestOrigin.replace('://', '://publickey@')}/7`,
		received,
		failNext(count) {
			failures = count;
		},
		reset() {
			received.length = 0;
			failures = 0;
		},
		close: () =>
			Promise.all(
				[pages, ingest].map(
					(server) =>
						new Promise<void>((resolve) => {
							server.closeAllConnections();
							server.close(() => resolve());
						}),
				),
			).then(() => undefined),
	};
}

/** The parsed envelope: header and the event item. */
export function parseEnvelope(body: string): {
	header: Record<string, unknown>;
	event: Record<string, unknown>;
} {
	const [header, , event] = body.split('\n');
	return { header: JSON.parse(header ?? '{}'), event: JSON.parse(event ?? '{}') };
}
