// Serves the example and dist/ on http://127.0.0.1:4173 (no dependencies).
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { extname, join, normalize } from 'node:path';

const ROOT = join(import.meta.dirname, '..', '..');
const ALLOWED = [join(ROOT, 'dist'), join(ROOT, 'examples', 'browser')];
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8' };
const PORT = Number(process.env.PORT ?? 4173);

createServer(async (req, res) => {
	const path = new URL(req.url ?? '/', 'http://x').pathname;
	const file = normalize(join(ROOT, path === '/' ? 'examples/browser/index.html' : path));
	if (!ALLOWED.some((dir) => file.startsWith(`${dir}/`))) return void res.writeHead(404).end();
	try {
		const body = await readFile(file);
		res.writeHead(200, { 'content-type': TYPES[extname(file)] ?? 'application/octet-stream' });
		res.end(body);
	} catch {
		res.writeHead(404).end();
	}
}).listen(PORT, '127.0.0.1', () => {
	console.log(`Sentinel browser example: http://127.0.0.1:${PORT}/?dsn=<your DSN>`);
});
