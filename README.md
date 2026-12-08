# Sentinel JS

Our own JavaScript SDK for sending errors from browsers, React and Astro apps, React Native and Expo apps, and server applications (Node, Deno and Cloudflare Workers) to [Sentinel](https://github.com/didisouzacosta/sentinel-lab). It has no dependency on any `@sentry/*` package, or on any other library (React and React Native are optional peers of the `/react` and `/react-native` entries). It is the JavaScript counterpart of [SentinelKit](https://github.com/didisouzacosta/sentinel-ios), the iOS SDK.

> **Status: 0.4.0.** Browsers, React, Astro, React Native (Hermes), Node, Deno, Cloudflare Workers and Hono work end to end against Sentinel. Bun should work through the Node entry but is not tested. Before 1.0, a minor version may change the API. The plan, with decisions, requirements, acceptance criteria and phases, is in [`docs/plano-sdk-js.md`](https://github.com/didisouzacosta/sentinel-js/blob/main/docs/plano-sdk-js.md).

## Install

```bash
npm install @didisouzacosta/sentinel     # browsers, Node, Bun, Cloudflare Workers, React Native
npx expo install @didisouzacosta/sentinel-expo @didisouzacosta/sentinel expo-constants expo-file-system   # Expo
deno add jsr:@didisouzacosta/sentinel    # Deno (or npm:@didisouzacosta/sentinel)
```

No dependencies. Each runtime has its own entry: `/browser`, `/node`, `/deno`, `/cloudflare`, `/hono` and `/react-native`, plus `/react` and `/astro` for those frameworks. Expo apps use [`@didisouzacosta/sentinel-expo`](expo), a small package on top of `/react-native`. Sentinel shows the DSN under Project settings → Client keys.

## Browser

```ts
import { Sentinel } from '@didisouzacosta/sentinel/browser';

Sentinel.start({
  dsn: import.meta.env.VITE_SENTINEL_DSN, // public: it can only send events
  release: 'web@2.3.0', // the release you upload source maps for
  environment: 'production',
});

Sentinel.capture(error, { tags: { flow: 'checkout' } });
```

Call `start` once, as early as possible on each page load. It targets ES2022 browsers (Chrome and Edge 94+, Firefox 93+, Safari 15.4+) and is tested in Chromium; `keepalive` needs Firefox 133+, and older browsers send without it. Importing the module reads no browser global, so it is safe in server-side rendering; call `start` only in the browser (use `/node` or `/cloudflare` on the server).

- **Errors nobody catches:** `error` and `unhandledrejection` on `window` are captured as `error` (the page keeps running). Nothing is prevented: the browser console still shows them. A cross-origin `Script error.` with no details is skipped; add `crossorigin` to the `<script>` tag (and CORS on its server) to see those errors.
- **The page is the request:** each event carries the page URL (fragment removed, secret-looking query values masked) and the user-agent. Never cookies, `localStorage` or form contents.
- **Stack frames** keep the script's full URL without query or fragment, which is the `file_url` Sentinel looks up source maps by. Frames from the page's own origin are in app; other origins (CDNs, extensions) and `/node_modules/` are not. Chrome, Firefox and Safari stacks are parsed.
- **Breadcrumbs (automatic, both on by default):** history navigation (`pushState`, `replaceState`, back and forward, hash changes) with masked URLs, and **failed** `fetch` calls only (status 400+ or a network error: method, masked URL, status). Never the console, clicks or typed text. Turn them off with `breadcrumbs: { navigation: false, fetch: false }`.
- **Delivery:** a CORS "simple" request (`text/plain`, no custom header, no preflight, `credentials: 'omit'`), with `keepalive` for bodies up to 60 kB. When the page is closed (`pagehide`), what is still waiting, including events in a retry backoff, goes out as `keepalive` fetches without cookies. When it only turns hidden (a tab switch), only what may be sent now goes; events in a backoff stay for the retry. Nothing is sent early during a rate limit (429). These exit sends are not retried: an answer that arrives after the page is gone cannot be acted on. Browsers whose fetch has no `keepalive` (Firefox before 133) use `navigator.sendBeacon` instead, which carries whatever cookies the browser holds for the Sentinel origin; Sentinel's ingestion ignores them.
- **Content Security Policy:** allow the Sentinel origin in `connect-src`, for example `connect-src 'self' https://sentinel.example.com`. `fetch` and `sendBeacon` both use `connect-src`.
- **Consent:** by default events are sent right away (`consent: 'notRequired'`). Where you need the visitor's consent first, pass `consent: 'required'`: events wait in memory (the last 10) until `Sentinel.grantConsent()`, and `Sentinel.revokeConsent()` stops sending and drops what was waiting. Nothing is stored between page loads, so call `grantConsent()` on each load once your consent banner says yes.
- **Size:** about 7.5 KiB gzip once bundled and minified; CI fails above 8 KiB (`npm run size`).

## Astro (4+)

The integration adds the browser SDK to every page:

```js
// astro.config.mjs
import sentinel from '@didisouzacosta/sentinel/astro';
import { defineConfig } from 'astro/config';

export default defineConfig({
  integrations: [
    sentinel({
      dsn: process.env.PUBLIC_SENTINEL_DSN, // read at build time; public, it can only send events
      release: 'site@1.4.0',
      environment: 'production',
    }),
  ],
});
```

Astro does not load `.env` files into `process.env` for the config: set the variable in the build's environment (CI, `CLOUDFLARE_ENV` builds), or read `.env` with `loadEnv` from `vite`.

Everything in the Browser section applies to the pages. The script is a module, so it starts after the HTML is parsed: an error an inline script throws before that is not seen. The options travel into the page as JSON, so functions (`beforeSend`, `fetch`) are refused: for those, skip the integration and call `Sentinel.start` from `/browser` in a script of your own. Without a DSN (a local build), nothing is added to the pages. The script is bundled with the site's own (no inline code, so no CSP hash), and the page can still import `Sentinel` from `/browser` to call `capture`, `setUser` or `grantConsent`: it is the same instance.

Server routes run in the adapter's runtime. Add the middleware with that runtime's SDK:

```ts
// src/middleware.ts, Cloudflare adapter
import { sentinelMiddleware } from '@didisouzacosta/sentinel/astro';
import { Sentinel } from '@didisouzacosta/sentinel/cloudflare';
import { env } from 'cloudflare:workers';

export const onRequest = sentinelMiddleware({
  sentinel: Sentinel,
  start: () => ({ dsn: env.SENTINEL_DSN, release: 'site@1.4.0', environment: 'production' }),
});
```

On the Node adapter, use `Sentinel` from `/node` and `process.env`. With other middleware, put Sentinel's first: `sequence(sentinelMiddleware(…), yours)`. It sees what the others throw, and it hands back a new `Response` for pages (to follow the body), so header changes a middleware makes before it, after `next()`, would land on the old one.

- **What it captures**, as `error` with the route pattern (`/orders/[id]`, Astro 5+) and the method as tags and the request (allowlisted headers, masked URL):
  - what a page's frontmatter, an endpoint or a later middleware throws. The error is thrown again, so Astro still answers with its error page;
  - what a layout or component throws while the page streams (most of them render after Astro answered). Astro only logs those and cuts the page short; the middleware follows the page's body to catch them.
- **The URL** is the one Astro builds, from its `site` and `security.allowedDomains` settings: without them the Node adapter reports `localhost`.
- **Not seen:** errors Astro turns into a response itself, such as a bug inside an Action (`defineAction`): Astro answers 500 with its own JSON and keeps the error. Call `Sentinel.capture` in the action's handler for those. Prerendered pages run the middleware at build time and are skipped.
- **Delivery on Workers:** the events go out through `waitUntil` (`locals.cfContext` on `@astrojs/cloudflare` 13+, `locals.runtime.ctx` before), so the response is not delayed. Astro streams pages, so the flush starts when the body ends: what a component rendered late captures itself still goes out.
- **Starting:** `start` runs on the first request with its context, so it can read Worker bindings (`env` of `cloudflare:workers` on `@astrojs/cloudflare` 13+, `context.locals.runtime.env` before), and only once: if it throws or the DSN is missing, the SDK stays off until the next deploy and the site keeps serving. Without `sentinel`, the middleware reports to whichever SDK the app started.
- **Source maps:** build with `vite.build.sourcemap: true` and upload the client maps for the same `release` (see the Sentinel guide). The integration reads nothing from them.

## React (18+)

`@didisouzacosta/sentinel/react` adds what only React knows: the component stack, and the errors React catches itself in error boundaries, which never reach the page's error handlers. Start the browser SDK first; this entry captures with it.

```tsx
import { Sentinel } from '@didisouzacosta/sentinel/browser';
import { ErrorBoundary, rootErrorHandlers } from '@didisouzacosta/sentinel/react';
import { createRoot } from 'react-dom/client';

Sentinel.start({ dsn: import.meta.env.VITE_SENTINEL_DSN, release: 'web@2.3.0' });

// React 19: the root's error options.
createRoot(document.getElementById('root')!, rootErrorHandlers()).render(<App />);

// React 18 and 19: a boundary around a part of the page.
<ErrorBoundary
  tags={{ area: 'checkout' }}
  fallback={({ eventId, resetError }) => <Oops reference={eventId} onRetry={resetError} />}
>
  <Checkout />
</ErrorBoundary>;
```

- **`rootErrorHandlers()` (React 19)** fills `onUncaughtError`, `onCaughtError` and `onRecoverableError` of `createRoot` or `hydrateRoot`. Uncaught errors (React unmounts the root) are sent with `handled: false`; errors a boundary caught with `handled: true`; recoverable ones (React recovered, for example from a hydration mismatch) as `warning`. Then each handler does what React does by default: `reportError` for uncaught and recoverable errors, the console for caught ones. Pass `onUncaughtError` (and the others) to run your own callback instead; it gets the event id.
- **`<ErrorBoundary>` (React 18 and 19)** sends what it catches, with its `tags`, and renders `fallback`: a node, or a function of `{ error, eventId, resetError }`. Without a fallback it renders nothing. `onError(error, componentStack, eventId)` and `onReset(error)` are optional.
- **The component stack** goes in the event's `contexts.react.componentStack`, with the React version. Script URLs lose their query and fragment, like stack frames; very deep trees are cut at 8 KiB.
- **One event per error:** an error the root handler and a boundary both see, or that `reportError` brings back to the page's error handler, is sent once. A Sentinel boundary keeps its errors (with its tags); the root handler leaves them to it. The same error object thrown again later (a cached error after `resetError`) is a new event.
- **React 18** only has `onRecoverableError` among the root options, so `rootErrorHandlers()` there sends recoverable errors only. Errors nobody caught reach the page's error handler (captured by the browser SDK, without the component stack), and errors other boundaries catch are not reported (in production builds). Wrap the parts you care about in `<ErrorBoundary>`.
- **Development builds:** React 18's development build renders a failing component again on purpose and reports each attempt as a page error, so in development the browser SDK also sends those as `onerror` events (two or three per error). Production builds, and React 19 in development, send one event per error. In development the handlers also log less than React does (no "The above error occurred in…" hint).
- **Thrown non-objects** (`throw 'oops'`) cannot be recognized when they come back, so the root handler and the page's error handler may each send one.
- **React itself is an optional peer** (`react >= 18`): only this entry imports it, and apps that do not use React do not need it. On JSR the entry imports `npm:react@^19` (Deno specifiers cannot say "18 or 19"); a Deno app on React 18 should import `npm:@didisouzacosta/sentinel/react` instead.

See [`examples/react`](examples/react) (Vite, React 19).

## React Native and Expo

**Expo** ([`@didisouzacosta/sentinel-expo`](expo)): add the config plugin, then start the SDK once in the app's entry file.

```jsonc
// app.json
{ "expo": { "plugins": [["@didisouzacosta/sentinel-expo", { "dsn": "https://<key>@sentinel.example.com/<id>", "project": "my-app" }]] } }
```

```tsx
// app/_layout.tsx
import { Sentinel } from '@didisouzacosta/sentinel-expo';

Sentinel.start(); // DSN, release and storage come from the app config
// after the person agrees (consent defaults to 'required' on mobile):
Sentinel.grantConsent();
```

Release builds have Hermes bytecode; upload its source map after each build so Sentinel shows the original files and lines:

```bash
SENTINEL_AUTH_TOKEN=wst_… npx sentinel-expo upload-sourcemaps
```

**React Native without Expo** (`@didisouzacosta/sentinel/react-native`): pass your own storage, release and DSN.

```ts
import AsyncStorage from '@react-native-async-storage/async-storage';
import { Sentinel } from '@didisouzacosta/sentinel/react-native';

Sentinel.start({ dsn: 'https://…', release: 'my-app@1.4.0+52', storage: AsyncStorage });
```

- **Errors nobody caught** reach React Native's global handler (`ErrorUtils`). A fatal error is sent as `fatal` with `handled: false`: the SDK saves it, tries to send it for up to `fatalFlushMs` (2 s), and only then lets React Native end the app (or show the red screen in development). A non-fatal one is sent as `error`.
- **Promise rejections nobody handled** are captured with Hermes, in release too (React Native only tracks them in development). In development they still reach the LogBox. Apps on JSC get no rejections.
- **A queue that survives the crash:** with `storage` (`getItem`/`setItem`, synchronous or asynchronous: AsyncStorage, MMKV, a file), the queue, including what waits for consent, is saved on every change, up to 30 events and 1 MiB, and sent first on the next launch. The Expo package saves it in a file in the cache folder (out of backups) with synchronous writes, so a fatal error is on disk before the app ends. If the saved queue cannot be read, that launch keeps its events in memory and never overwrites the file. Without `storage` the queue lives in memory.
- **Consent** defaults to `required`: nothing is sent before `Sentinel.grantConsent()`; `revokeConsent()` also deletes what is saved. Consent is not remembered between launches, so call `grantConsent()` after `start()` on each launch once the person has agreed; until then, saved events wait (up to `maxQueue`). Pass `consent: 'notRequired'` if your app does not need it.
- **Coming back to the foreground** retries the queue at once; app state changes become `app.lifecycle` breadcrumbs.
- **Context** says `os` (name and version), `device` (model and manufacturer on Android; `tv`, `car`, `watch` or `desk` when Android reports that UI mode; on iOS, the interface idiom: `phone`, `pad`, `tv`…) and `runtime` (Hermes, React Native version). Never a serial number, a build fingerprint or an install id.
- **Stack frames** name the bundle (`main.jsbundle` on iOS, `index.android.bundle` on Android), without the device path: that is the `fileUrl` the source map is uploaded under. Without an uploaded map, a release build's frames point into the bytecode bundle.
- **Not covered:** native crashes (on iOS, use [SentinelKit](https://github.com/didisouzacosta/sentinel-ios) alongside), source maps for development builds and EAS Update bundles.
- **On npm only:** the entry imports `react-native`, which JSR cannot resolve.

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
  - secret-looking query values (token, key, secret, password, auth, signature, session, jwt…, and the one-time `code`, `otp`, `ticket` and `nonce` of sign-in callbacks) are masked in the URL and in `Referer`/`Origin`;
  - file paths: under the working directory they become relative; under the home directory they start with `~`; there is never an `abs_path`;
  - `beforeSend` can change or drop any event; add the headers you need there.
- **Per-request context:** pass `{ tags, user, request, contexts, fingerprint, level }` as the second argument of `capture`. The shared scope (`setTag`, `setUser`) is for things that hold for the whole process.
- **`capture` never throws.** It returns the event id, or `''` when the SDK is off, `beforeSend` dropped the event, or it could not be encoded (a `toJSON` that throws). Cycles and BigInts in contexts are encoded as `"[Circular]"` and text.
- **`capture({ message, level })` sends a message.** A plain object whose only keys are `message` (a string) and `level` is read as a message, not as an error: a JSON API error like `{ message: 'Not found' }` passed to `capture` becomes a message event. Wrap it in an `Error` to capture it as an error. Errors the runtime catches by itself are always captured as errors.

## Deno (2+)

```ts
import { Sentinel } from '@didisouzacosta/sentinel/deno';

Sentinel.start({ dsn: Deno.env.get('SENTINEL_DSN'), release: 'api@1.4.0' });

Deno.serve(async (request) => {
  try {
    return await handle(request);
  } catch (error) {
    Sentinel.capture(error, { request }); // a Request is fine: only safe headers and a masked URL are sent
    return new Response('Internal error', { status: 500 });
  }
});
```

- **Permissions:** the SDK needs only `--allow-net=<DSN host>`. It never reads files or environment variables, so Deno never prompts for it (reading `SENTINEL_DSN` as above is your app's `--allow-env`).
- **Errors nobody catches** (an uncaught throw, an unhandled rejection, a throw at the top level of the main module) are captured as `fatal`. The SDK holds Deno's exit, prints the error the way Deno does, sends it for up to 2 s, then exits with code 1.
  - If your app's own `error` or `unhandledrejection` listener calls `preventDefault()`, your app keeps running and the event is captured as `error`.
- **Delivery:** the same queue as on Node. When the event loop runs out of work, the SDK sends what is waiting (once per run, for up to 2 s, so an unreachable Sentinel adds at most 2 s to the exit), and a script that ends normally does not lose its last events. Retries never keep a finished script alive.
- **File paths:** under the main module's folder they become relative (`main.ts`, `lib/db.ts`); under a home folder they start with `~`. Frames from `jsr.io`, `deno.land` or other URLs, and from Deno's npm cache, are not marked in app (so an app run straight from a URL, `deno run https://…`, has no frame in app).
- **Before `Deno.exit()`:** call `await Sentinel.flush()` first. `Deno.exit` ends the process right away, without the event that sends what is waiting.
- **Web Workers:** inside a worker, an uncaught error is sent, then thrown again so it still reaches the parent's `onerror` (the SDK never calls `Deno.exit` there). Paths in a worker are absolute, with home folders as `~`, because `Deno.mainModule` is not set in workers.
- **Not covered:** `SIGTERM` and `SIGINT`. Deno ends right away on them, and re-raising a signal needs `--allow-run`. On a server, call `await Sentinel.flush()` in your own shutdown handler.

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
- **Stack frames** point into your bundle (`index.js:120`); Sentinel maps them to your source once the bundle's source map is uploaded for the release (see Sentinel's Cloudflare Workers guide).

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

## Development

```bash
npm install
npm test              # unit tests (Node)
npm run test:workerd  # runtime suite inside workerd (Cloudflare Workers)
npm run test:deno     # runtime suite in Deno (needs Deno 2)
npm run test:browser  # /browser in a real Chromium (Playwright; run npm run build first)
npm run size          # gzip size of /browser, with its limit
npm run typecheck
npm run lint          # Biome
npm run build         # dist/ (ESM + .d.ts)
npm run check:package # AC6: packs the tarball and imports every entry in Node and Deno
```

**Releasing** (the owner, with their own npm and JSR accounts):

1. Move the `[Unreleased]` notes in `CHANGELOG.md` under the new version, and set the same version in `package.json`, `jsr.json` and `src/version.ts` (a test checks they match).
2. Merge, then tag the merge commit with the bare version (`0.2.0`, no `v`).
3. `npm publish` (runs lint, typecheck and tests first) and `deno publish`.

Agent rules come from the shared base in `.ai/shared` (git submodule; clone with `--recurse-submodules`). The project's guide is in `.ai/PROJECT_GUIDE.md`.
