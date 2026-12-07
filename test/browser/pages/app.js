// The page's own code: frames from this file are in_app.
import { Sentinel } from '/dist/runtime/browser.js';

function throwFromApp(message) {
	throw new Error(message);
}

window.app = {
	Sentinel,
	throwLater(message) {
		setTimeout(() => throwFromApp(message), 0);
	},
	rejectLater(message) {
		setTimeout(() => {
			Promise.reject(new TypeError(message));
		}, 0);
	},
	captureHandled(message) {
		try {
			throwFromApp(message);
		} catch (error) {
			return Sentinel.capture(error, { tags: { flow: 'checkout' } });
		}
	},
	async fetchStatus(url) {
		try {
			return (await fetch(url)).status;
		} catch {
			return 0;
		}
	},
};
window.appReady = true;
