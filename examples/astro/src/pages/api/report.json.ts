import type { APIRoute } from 'astro';

export const GET: APIRoute = () => {
	throw new RangeError('Report period out of range');
};
