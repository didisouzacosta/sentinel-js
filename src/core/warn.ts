const INTERVAL_MS = 60_000;

/** One console line per minute at most, so a broken setup never floods the app's logs (R13). */
export function createWarner(now: () => number = Date.now): (message: string) => void {
	let last = Number.NEGATIVE_INFINITY;
	return (message: string) => {
		const time = now();
		if (time - last < INTERVAL_MS) return;
		last = time;
		try {
			console.warn(`[sentinel] ${message}`);
		} catch {
			// console may be unavailable
		}
	};
}
