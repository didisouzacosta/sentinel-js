# Sentinel JS

Our own JavaScript SDK for sending errors from server applications (Node, Deno and Cloudflare Workers) to [Sentinel](https://github.com/didisouzacosta/sentinel-lab). It has no dependency on any `@sentry/*` package, or on any other library. It is the server-side counterpart of [SentinelKit](https://github.com/didisouzacosta/sentinel-ios), the iOS SDK.

> **Status: phase 2 (Cloudflare Workers and Hono).** Node, Cloudflare Workers and Hono work end to end against Sentinel. Deno comes in phase 3. Nothing is published yet (phase 4); install it from GitHub. The plan, with decisions, requirements, acceptance criteria and phases, is in [`docs/plano-sdk-js.md`](docs/plano-sdk-js.md).

## Node (22+)

```ts
import { Sentinel } from '@didisouzacosta/sentinel/node';

Sentinel.start({
  dsn: process.env.SENTINEL_DSN, // Sentinel → Project settings → Client keys
  release: 'api@1.4.0',
  environment: 'production', // the default
});

try {
  await chargeCard(order);
} catch (error) {
  Sentinel.capture(error, { tags: { route: '/orders' } });
}

Sentinel.capture({ message: 'Queue is full', level: 'warning' });
Sentinel.setTag('region', 'sa-east');
Sentinel.setUser({ id: 'business_123' }); // only an id, never e-mail or IP
Sentinel.addBreadcrumb({ category: 'db', message: 'select orders' });
await Sentinel.flush(2000); // optional: wait for delivery
```

- **Errors nobody catches** are captured as `fatal`:
  - `uncaughtException`: the error is printed, then after up to 2 s spent sending it, the process exits with code 1, as Node does. If your app has its own `uncaughtException` listener, the process is left to it.
  - Unhandled rejections: in Node's default mode they crash the process, and are captured on the way out.
  - With `--unhandled-rejections=warn`, `warn-with-error-code` or `none`, rejections are captured as `error` and the process keeps running, with Node's warning and exit code unchanged.
- **Delivery:** events wait in memory (30 by default; the oldest waiting one is dropped first) and are sent one by one.
  - A 429 waits for `Retry-After` (at least 1 s).
  - Server and network errors retry after 30 s, doubling up to 1 h.
  - `beforeExit` and `SIGTERM` flush first, for up to 2 s. After the flush, `SIGTERM` ends the process unless your app listens to it. A request already in flight can keep the process alive for up to 10 s on `beforeExit`.
  - `flush(ms)` and `close(ms)` always settle by their deadline, even when Sentinel is unreachable.
  - Nothing is written to disk.
- **Privacy by default:**
  - no request body, no client IP;
  - request headers are an **allowlist** (`accept*`, `cache-control`, `content-*`, `host`, `origin`, `referer`, `user-agent`, `x-request-id`, `x-correlation-id`, `cf-ray`, `x-forwarded-proto`, `x-forwarded-host`). Everything else is dropped: `Authorization`, cookies, API keys, every client-IP header;
  - secret-looking query values (token, key, secret, password, auth, signature, session, jwt…) are masked in the URL and in `Referer`/`Origin`;
  - file paths: under the working directory they become relative; under the home directory they start with `~`; there is never an `abs_path`;
  - `beforeSend` can change or drop any event; add the headers you need there.
- **Per-request context:** pass `{ tags, user, request, contexts, fingerprint, level }` as the second argument of `capture`. The shared scope (`setTag`, `setUser`) is for things that hold for the whole process.
- **`capture` never throws.** It returns the event id, or `''` when the SDK is off, `beforeSend` dropped the event, or it could not be encoded (a `toJSON` that throws). Cycles and BigInts in contexts are encoded as `"[Circular]"` and text.
- **`capture({ message, level })` sends a message.** A plain object whose only keys are `message` (a string) and `level` is read as a message, not as an error: a JSON API error like `{ message: 'Not found' }` passed to `capture` becomes a message event. Wrap it in an `Error` to capture it as an error. Errors the runtime catches by itself are always captured as errors.

## Cloudflare Workers

```ts
import { Sentinel, withSentinel } from '@didisouzacosta/sentinel/cloudflare';

export default withSentinel(
  (env: Env) => ({ dsn: env.SENTINEL_DSN, release: env.RELEASE }),
  {
    async fetch(request, env, ctx) {
      try {
        return await handle(request, env);
      } catch (error) {
        Sentinel.capture(error, { request, tags: { area: 'checkout' } });
        return new Response('error', { status: 500 });
      }
    },
  },
);
```

- **`withSentinel`:**
  - starts the SDK from `env` on the first request;
  - wraps `fetch`, `scheduled` and `queue`;
  - captures what they throw, then throws it again, so your Worker's response does not change;
  - sends each request's events through `ctx.waitUntil` (for up to 10 s).
- **No `nodejs_compat` needed.** The SDK uses only web APIs.
- **Concurrency:** Workers run many requests in the same isolate, so pass per-request data in `capture`'s second argument (`request`, `tags`, `user`) rather than with `setTag`/`setUser`. A `Request` can be passed as is.
- **During an outage,** each request only sends what may be sent now; a failed event is retried by the first request after its backoff ends, not by every request.
- **Concurrent requests share one queue.** An event captured during request B can be sent while request A's `waitUntil` is open. If Sentinel takes longer than 10 s to answer and A's `waitUntil` ends mid-send, that send is given up after 15 s and its event is sent again by a later request (Sentinel ignores the duplicate), or lost if the isolate is evicted first.
- **Stack frames** point into your bundle (`index.js:120`) until server-side source maps exist.

## Hono

```ts
import { Hono } from 'hono';
import { sentinel } from '@didisouzacosta/sentinel/hono';

const app = new Hono();
app.use('*', sentinel());
```

- **Why a middleware:** Hono catches handler errors itself (`app.onError`), so they never reach `withSentinel`. The middleware captures them after `next()`, with `route`, `method` and `request_id` tags (from `X-Request-Id`, or Hono's `requestId()` middleware) and the request, without changing the response.
- **Not captured:** `HTTPException` with a status below 500 (404, 401…).
- **Which `Sentinel` it uses:** whichever the app started, whether from `/node`, `/cloudflare` or `/deno`. On Workers without `withSentinel`, let it start the SDK from the bindings with `sentinel({ start: (env) => ({ dsn: env.SENTINEL_DSN }) })`.
- **No dependency on Hono.** The middleware relies only on the shape of Hono 4's `Context`.

Until phase 4 publishes the package, install it from GitHub: `npm install github:didisouzacosta/sentinel-js`. npm runs the `prepare` script, which builds `dist/`.

## Development

```bash
npm install
npm test              # unit tests (Node)
npm run test:workerd  # runtime suite inside workerd (Cloudflare Workers)
npm run test:deno     # runtime suite in Deno (needs Deno 2)
npm run typecheck
npm run lint          # Biome
npm run build         # dist/ (ESM + .d.ts)
```

Agent rules come from the shared base in `.ai/shared` (git submodule; clone with `--recurse-submodules`). The project's guide is in `.ai/PROJECT_GUIDE.md`.
