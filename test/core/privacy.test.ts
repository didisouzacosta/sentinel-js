import { describe, expect, it } from 'vitest';
import { sanitizeRequest, sanitizeUrl } from '../../src/core/privacy.ts';

describe('sanitizeUrl', () => {
	it('masks secret-looking query values and drops user info and fragment', () => {
		expect(
			sanitizeUrl('https://user:pass@api.example.com/orders?id=7&token=abc&apiKey=k#top'),
		).toBe('https://api.example.com/orders?id=7&token=%5BFiltered%5D&apiKey=%5BFiltered%5D');
	});

	it('returns undefined for invalid URLs', () => {
		expect(sanitizeUrl('/relative')).toBeUndefined();
	});

	it('masks one-time values of OAuth callbacks by whole name only', () => {
		expect(
			sanitizeUrl(
				'https://app.example.com/callback?code=abc&state=xyz&otp=1&ticket=t&nonce=n&zipcode=01000',
			),
		).toBe(
			'https://app.example.com/callback?code=%5BFiltered%5D&state=xyz&otp=%5BFiltered%5D&ticket=%5BFiltered%5D&nonce=%5BFiltered%5D&zipcode=01000',
		);
	});
});

describe('sanitizeRequest', () => {
	it('keeps only allowlisted headers: no credentials, cookies or client IPs, never a body', () => {
		const request = sanitizeRequest({
			url: 'https://api.example.com/orders',
			method: 'post',
			headers: new Headers({
				Authorization: 'Bearer secret',
				Cookie: 'sid=1',
				'X-Forwarded-For': '1.2.3.4',
				'CF-Connecting-IP': '1.2.3.4',
				'Cf-Access-Jwt-Assertion': 'jwt',
				'X-Access-Token': 't',
				'Api-Key': 'k',
				'Fly-Client-IP': '5.6.7.8',
				'X-Vercel-Forwarded-For': '5.6.7.8',
				Referer: 'https://app.example.com/page?session=abc&tab=2#x',
				'Content-Type': 'application/json',
				'User-Agent': 'curl/8',
			}),
		});
		expect(request).toEqual({
			url: 'https://api.example.com/orders',
			method: 'POST',
			headers: {
				'content-type': 'application/json',
				'user-agent': 'curl/8',
				referer: 'https://app.example.com/page?session=%5BFiltered%5D&tab=2',
			},
		});
	});

	it('accepts Node-style header records with array values', () => {
		expect(
			sanitizeRequest({ headers: { accept: ['a', 'b'], 'set-cookie': ['x'], skip: undefined } })
				.headers,
		).toEqual({ accept: 'a, b' });
	});
});
