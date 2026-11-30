/** Milliseconds to wait from a `Retry-After` value (seconds or an HTTP date); `undefined` when absent or invalid. */
export function parseRetryAfter(
	header: string | null | undefined,
	now: number,
): number | undefined {
	if (header === null || header === undefined) return undefined;
	const value = header.trim();
	if (value === '') return undefined;
	if (/^\d+$/.test(value)) return Number(value) * 1000;
	const date = Date.parse(value);
	if (Number.isNaN(date)) return undefined;
	return Math.max(0, date - now);
}
