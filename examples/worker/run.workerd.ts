import { createExecutionContext, env, waitOnExecutionContext } from 'cloudflare:test';
import { expect, it } from 'vitest';
import worker from './index.ts';

// Not part of `npm test`: sends real events to the Sentinel in SENTINEL_DSN (see vitest.config.ts here).
it('sends a Hono handler error and a cron failure to Sentinel', async () => {
	const bindings = env as { SENTINEL_DSN: string };
	expect(bindings.SENTINEL_DSN).not.toBe('');
	const ctx = createExecutionContext();
	const response = await worker.fetch?.(
		new Request('https://example.test/orders/7?token=secret', {
			headers: { 'x-request-id': 'example-req-1', authorization: 'Bearer secret' },
		}),
		bindings,
		ctx,
	);
	expect(response?.status).toBe(500);
	await waitOnExecutionContext(ctx);

	const cronCtx = createExecutionContext();
	await expect(
		worker.scheduled?.({ cron: '*/5 * * * *', scheduledTime: Date.now() }, bindings, cronCtx),
	).rejects.toThrow('Example cron failure');
	await waitOnExecutionContext(cronCtx);
});
