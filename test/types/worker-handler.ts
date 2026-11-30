// Type test (tsconfig.workers.json, not run): a handler typed with the real
// Workers types must be accepted by withSentinel, and the result must still
// be an ExportedHandler.
import { withSentinel } from '../../src/runtime/cloudflare.ts';

interface Env {
	SENTINEL_DSN: string;
}

const handler = {
	async fetch(_request: Request, _env: Env, ctx: ExecutionContext) {
		ctx.passThroughOnException();
		return new Response('ok');
	},
	async scheduled(controller: ScheduledController, _env: Env, _ctx: ExecutionContext) {
		controller.noRetry();
	},
	async queue(batch: MessageBatch, _env: Env, _ctx: ExecutionContext) {
		batch.ackAll();
	},
} satisfies ExportedHandler<Env>;

export default withSentinel(
	(env: Env) => ({ dsn: env.SENTINEL_DSN }),
	handler,
) satisfies ExportedHandler<Env>;
