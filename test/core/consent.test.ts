import { describe, expect, it } from 'vitest';
import { MAX_PENDING_CONSENT } from '../../src/core/client.ts';
import { createSentinel, type RuntimeAdapter } from '../../src/core/sentinel.ts';
import { eventOf, FakeClock, fakeFetch, settle } from '../support/fakes.ts';

const DSN = 'https://pubkey@sentinel.example.com/4';

function setup(adapter: Partial<RuntimeAdapter> = {}) {
	const { fetch, requests } = fakeFetch();
	let id = 0;
	const sentinel = createSentinel(
		{ platform: 'node', contexts: () => ({}), ...adapter },
		{
			clock: new FakeClock(),
			fetch,
			newEventId: () => (++id).toString(16).padStart(32, '0'),
		},
	);
	return { sentinel, requests };
}

const messages = (requests: Array<{ body: string }>) =>
	requests.map((r) => (eventOf(r.body).message as { formatted: string }).formatted);

describe('consent (W6)', () => {
	it('sends right away by default', async () => {
		const { sentinel, requests } = setup();
		sentinel.start({ dsn: DSN });
		sentinel.capture({ message: 'now' });
		await settle();
		expect(messages(requests)).toEqual(['now']);
	});

	it("with consent: 'required', keeps events until grantConsent, then sends them in order", async () => {
		const { sentinel, requests } = setup();
		sentinel.start({ dsn: DSN, consent: 'required' });
		expect(sentinel.capture({ message: 'first' })).not.toBe('');
		sentinel.capture({ message: 'second' });
		await settle();
		expect(requests).toHaveLength(0);
		sentinel.grantConsent();
		await settle();
		expect(messages(requests)).toEqual(['first', 'second']);
		sentinel.capture({ message: 'after' });
		await settle();
		expect(messages(requests)).toEqual(['first', 'second', 'after']);
	});

	it(`keeps only the last ${MAX_PENDING_CONSENT} events while waiting`, async () => {
		const { sentinel, requests } = setup();
		sentinel.start({ dsn: DSN, consent: 'required' });
		for (let i = 0; i < MAX_PENDING_CONSENT + 3; i++) sentinel.capture({ message: `m${i}` });
		sentinel.grantConsent();
		expect(await sentinel.flush(1000)).toBe(true);
		expect(messages(requests)).toEqual(
			Array.from({ length: MAX_PENDING_CONSENT }, (_, i) => `m${i + 3}`),
		);
	});

	it('takes grantConsent called before start', async () => {
		const { sentinel, requests } = setup();
		sentinel.grantConsent();
		sentinel.start({ dsn: DSN, consent: 'required' });
		sentinel.capture({ message: 'ok' });
		await settle();
		expect(messages(requests)).toEqual(['ok']);
	});

	it('revokeConsent stops sending and forgets what was waiting', async () => {
		const { sentinel, requests } = setup();
		sentinel.start({ dsn: DSN, consent: 'required' });
		sentinel.capture({ message: 'dropped' });
		sentinel.revokeConsent();
		sentinel.grantConsent();
		sentinel.capture({ message: 'kept' });
		await settle();
		expect(messages(requests)).toEqual(['kept']);
		sentinel.revokeConsent();
		sentinel.capture({ message: 'held' });
		await settle();
		expect(messages(requests)).toEqual(['kept']);
	});

	it("follows the entry's default when the option is not set", async () => {
		const { sentinel, requests } = setup({ defaultConsent: 'required' });
		sentinel.start({ dsn: DSN });
		sentinel.capture({ message: 'held' });
		await settle();
		expect(requests).toHaveLength(0);
		const other = setup({ defaultConsent: 'required' });
		other.sentinel.start({ dsn: DSN, consent: 'notRequired' });
		other.sentinel.capture({ message: 'sent' });
		await settle();
		expect(messages(other.requests)).toEqual(['sent']);
	});
});
