/** A parsed DSN: `http(s)://<public key>@<host>[:port][/prefix]/<project id>`. */
export interface Dsn {
	publicKey: string;
	projectId: string;
	/** `https://host[:port]` */
	origin: string;
	/** Path before the project id, kept for Sentinel behind a sub-path (`''` or `/prefix`). */
	pathPrefix: string;
	envelopeUrl: string;
	/**
	 * The DSN rebuilt from its parts (no legacy secret key): what a browser
	 * puts in the envelope header.
	 */
	raw: string;
}

const PROJECT_ID = /^[A-Za-z0-9_-]+$/;

/** Parses a DSN; anything malformed gives `null` (the SDK then stays off). */
export function parseDsn(raw: unknown): Dsn | null {
	if (typeof raw !== 'string' || raw.trim() === '') return null;
	let url: URL;
	try {
		url = new URL(raw.trim());
	} catch {
		return null;
	}
	if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
	let publicKey: string;
	try {
		publicKey = decodeURIComponent(url.username);
	} catch {
		return null;
	}
	if (!publicKey || !url.hostname) return null;
	const segments = url.pathname.split('/').filter(Boolean);
	const projectId = segments.pop();
	if (!projectId || !PROJECT_ID.test(projectId)) return null;
	const pathPrefix = segments.length > 0 ? `/${segments.join('/')}` : '';
	const origin = `${url.protocol}//${url.host}`;
	return {
		publicKey,
		projectId,
		origin,
		pathPrefix,
		envelopeUrl: `${origin}${pathPrefix}/api/${projectId}/envelope/`,
		raw: `${url.protocol}//${encodeURIComponent(publicKey)}@${url.host}${pathPrefix}/${projectId}`,
	};
}
