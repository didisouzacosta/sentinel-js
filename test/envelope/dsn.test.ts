import { describe, expect, it } from 'vitest';
import { parseDsn } from '../../src/envelope/dsn.ts';

describe('parseDsn', () => {
	it('parses a Sentinel DSN with a numeric project id', () => {
		expect(parseDsn('https://2b319b6a24805f52@sentinel.example.com/4')).toEqual({
			publicKey: '2b319b6a24805f52',
			projectId: '4',
			origin: 'https://sentinel.example.com',
			pathPrefix: '',
			envelopeUrl: 'https://sentinel.example.com/api/4/envelope/',
			raw: 'https://2b319b6a24805f52@sentinel.example.com/4',
		});
	});

	it('keeps a port and a path prefix', () => {
		const dsn = parseDsn('http://key@localhost:8787/tracker/12');
		expect(dsn?.envelopeUrl).toBe('http://localhost:8787/tracker/api/12/envelope/');
		expect(dsn?.pathPrefix).toBe('/tracker');
	});

	it('accepts UUID project ids and trims whitespace', () => {
		expect(parseDsn('  https://k@h.io/0f8e2c1a-1111-2222-3333-444455556666  ')?.projectId).toBe(
			'0f8e2c1a-1111-2222-3333-444455556666',
		);
	});

	it.each([
		undefined,
		null,
		'',
		'not a url',
		'ftp://k@h.io/1',
		'https://h.io/1',
		'https://k@h.io/',
		'https://k@h.io/a b',
		42,
	])('rejects %j', (raw) => {
		expect(parseDsn(raw)).toBeNull();
	});
});
