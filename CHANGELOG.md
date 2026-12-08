# Changelog

All notable changes to this SDK. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow [SemVer](https://semver.org/). Before 1.0, a minor version (0.x) may break the API.

## [Unreleased]

## [0.4.0] - 2026-12-08

### Added

- `@didisouzacosta/sentinel/react-native` (React Native 0.76+, Hermes; npm only):
  - errors nobody caught, from React Native's global handler: fatal ones as `fatal` (saved, then sent for up to `fatalFlushMs`, 2 s by default and at most 10 s, before React Native's own handler ends the app; a second fatal during that wait is handed on too), others as `error`, both `handled: false`;
  - promise rejections nobody handled, through Hermes' tracker, in release builds too; in development they still reach the LogBox;
  - `storage` (`getItem`/`setItem`, synchronous or asynchronous): the queue, consent-pending events included, is saved on every change (up to 30 events and 1 MiB) and sent first on the next launch, even while consent is still pending; `revokeConsent()` deletes it, including events still being sent or still being read; a queue that cannot be read, or that a newer SDK wrote, is never overwritten; `revokeConsent()` before `start()` (a saved "no") also forgets what an earlier run saved; the saved queue is kept per Sentinel host and project; the server drops an event it already has (by `event_id`), so one sent again after a crash is harmless;
  - a retry when the app comes back to the foreground, and `app.lifecycle` breadcrumbs;
  - `os`, `device` and `runtime` contexts without identifiers (no serial, fingerprint or install id);
  - consent defaults to `required`;
  - React Native is an optional peer dependency (`react-native >= 0.76`), imported by this entry only.
- [`@didisouzacosta/sentinel-expo`](expo) 0.1.0, a separate package for Expo apps (see its changelog).

### Changed

- The stack parser reads Hermes frames (`at fn (address at …/main.jsbundle:1:1234)`).
- Without `crypto.randomUUID` (Hermes), event ids come from `Math.random`.

## [0.3.0] - 2026-12-07

### Added

- `@didisouzacosta/sentinel/react` (React 18+):
  - `rootErrorHandlers(options)` for React 19's `createRoot` and `hydrateRoot`: uncaught errors (`handled: false`), errors boundaries caught (`handled: true`) and recoverable errors (`warning`), each with the component stack in `contexts.react`; afterwards React's default (`reportError` or the console), or the app's own callback with the event id;
  - `<ErrorBoundary>` for React 18 and 19: sends what it catches with its `tags`; `fallback` as a node or a function of `{ error, eventId, resetError }`; `onError` and `onReset`;
  - one event per error: the root handler and a boundary, or `reportError` and the page's error handler, do not send the same error twice in the same task; a cached error thrown again later is a new event;
  - component stacks lose the query and fragment of script URLs and are cut at 8 KiB;
  - React is an optional peer dependency (`react >= 18`), imported by this entry only; on JSR it is `npm:react@^19` (React 18 apps on Deno use the npm package);
  - in React 18 development builds, React's own replays of a failing render also reach the page's error handler as extra `onerror` events (documented; production builds send one event).
- `examples/react` (Vite, React 19), and Playwright tests with React DOM 19 and 18 in Chromium, in CI.

### Changed

- The runtime hooks for errors nobody caught (the page's `error` event, Node's `uncaughtException`, Deno's `error`) skip an error a framework layer already captured (React's root handlers, the Hono or Astro middleware), so it is sent once.
- `typesVersions` now also maps `/astro` and `/react`, for TypeScript setups without `exports` support.

## [0.2.1] - 2026-12-07

### Added

- `@didisouzacosta/sentinel/astro`:
  - `sentinel(options)`, an Astro integration that adds the browser SDK to every page (the options travel as JSON; functions are refused; nothing is added without a DSN; a legacy DSN secret is dropped before it reaches the page);
  - `sentinelMiddleware({ sentinel, start })` for server routes:
    - captures what a page, endpoint or later middleware throws, with the route pattern and method as tags, and throws it again;
    - captures what a layout or component throws while the page streams (Astro only logs those), by following the page's body;
    - sends through `waitUntil` on the Cloudflare adapter once the body ends;
    - `start(context)` is tried once per isolate; prerendered pages are skipped;
  - structural types only: the package still has no dependency on Astro.
- `examples/astro` (Node adapter) and Playwright tests that build and serve it, in CI.

## [0.2.0] - 2026-12-07

### Added

- `@didisouzacosta/sentinel/browser`:
  - captures `error` and `unhandledrejection` on `window` as `error`, without preventing them; skips cross-origin `Script error.` with no details;
  - sends CORS "simple" requests (`text/plain`, the DSN in the envelope header, `credentials: 'omit'`, `keepalive` up to 60 kB), so there is no preflight;
  - on `pagehide`, sends what is waiting as `keepalive` fetches without cookies, including events in a retry backoff (`navigator.sendBeacon` where fetch has no `keepalive`); when the page only turns hidden, events in a backoff stay for the retry;
  - the page URL (masked) and user-agent become the event's request;
  - frames keep the script URL without query or fragment (the source map `file_url`); in app means the page's own origin, outside `/node_modules/`;
  - automatic breadcrumbs for history navigation and failed `fetch` calls only, never the console (`breadcrumbs` option);
  - safe to import during server-side rendering.
- `consent` option (`'required'` or `'notRequired'`) with `Sentinel.grantConsent()` and `Sentinel.revokeConsent()`: up to 10 events wait in memory until consent. The default is `notRequired`.
- Firefox and Safari stack traces are parsed (`fn@url:line:col`, `async*`, `[native code]`, eval locations); lines whose location is not a URL are not frames.
- Contract fixture `test/fixtures/browser-error.envelope` (the `/browser` envelope), also checked by the Sentinel server.
- `examples/browser`, Playwright tests in Chromium (`npm run test:browser`) and a gzip size limit for `/browser` (`npm run size`, 8 KiB; 7.5 KiB today), all in CI.

### Changed

- Sends work where `AbortSignal.timeout` is missing (Safari before 16): the request goes without a timeout signal instead of failing every time.
- The one-time query values of sign-in callbacks (`code`, `otp`, `ticket`, `nonce`, whole names only) are masked in URLs, like tokens.
- `Dsn.raw` is rebuilt from the public key, host and project, so a legacy secret in the DSN is never sent.

## [0.1.0] - 2026-11-30

First release, on npm and JSR, under the MIT license.

### Added

- Plan for the SDK (`docs/plano-sdk-js.md`).
- Repository skeleton: ESM package with no runtime dependencies, TypeScript, Biome, Vitest, runtime smoke tests for Node, Deno and workerd, and CI for all three.
- Node 22 is the minimum (`engines`); Node 20 is out of support since April 2026.
- Core (runtime-neutral):
  - DSN parsing and envelope encoding (sorted keys, item length in UTF-8 bytes, ISO timestamps);
  - V8 stack parser with `in_app`;
  - `cause` chains (up to 5);
  - scope (50 tags, last 50 breadcrumbs, user with only an id, contexts);
  - request privacy (no body, credentials, cookies or client IP headers; secret query values masked);
  - transport mapping 2xx / 429 / 4xx / 5xx with `Retry-After`;
  - in-memory delivery queue with 30 s to 1 h backoff, and `flush`.
- `@didisouzacosta/sentinel/node`:
  - `Sentinel.start`, `capture` (errors and `{ message, level }`, with per-call context), `addBreadcrumb`, `setTag`/`setTags`, `setUser`, `setContext`, `withScope`, `flush` and `close`;
  - hooks for `uncaughtException`, unhandled rejections, `beforeExit` and `SIGTERM`;
  - file paths relative to the working directory.
- Contract fixture `test/fixtures/handled-error.envelope`, also checked by the Sentinel server.
- `@didisouzacosta/sentinel/cloudflare`:
  - `withSentinel(options | (env) => options, handler)` wraps `fetch`, `scheduled` and `queue`, captures and rethrows, and sends through `ctx.waitUntil`;
  - works without `nodejs_compat`.
- `@didisouzacosta/sentinel/hono`: the `sentinel()` middleware.
  - It captures `c.error` with `route`, `method` and `request_id` tags and the request.
  - It skips `HTTPException` below 500.
  - It does not depend on Hono.
- Frames from runtime module schemes (`cloudflare-internal:`, `cloudflare:`, `node:`, `ext:`, `deno:`…) are not marked in app; found in the Tem Horário pilot, where a D1 failure was titled by the runtime's own frame.
- `@didisouzacosta/sentinel/deno` (Deno 2+), needing only `--allow-net=<DSN host>`:
  - captures `error` and `unhandledrejection` on `globalThis` as `fatal`, then prints like Deno, flushes for up to 2 s and exits with code 1; when the app's own listener calls `preventDefault()`, the event is an `error` and the app keeps running;
  - flushes once on `beforeunload`, when the event loop runs out of work;
  - retry timers never keep a finished script alive (`Timeout.unref()` on Deno 2.9+, `Deno.unrefTimer` before);
  - file paths relative to the main module's folder, with home folders replaced first;
  - in a Web Worker, an uncaught error is sent, then thrown again so it reaches the parent.
- Frames from modules loaded from a URL (`https://jsr.io/…`, `https://deno.land/…`) and from Deno's npm cache are not marked in app.
- `flush(timeoutMs, { retryNow: false })`: sends only what may be sent now and settles as soon as the queue can only wait (used after each Worker request).

[Unreleased]: https://github.com/didisouzacosta/sentinel-js/compare/0.4.0...HEAD
[0.4.0]: https://github.com/didisouzacosta/sentinel-js/compare/0.3.0...0.4.0
[0.3.0]: https://github.com/didisouzacosta/sentinel-js/compare/0.2.1...0.3.0
[0.2.1]: https://github.com/didisouzacosta/sentinel-js/compare/0.2.0...0.2.1
[0.2.0]: https://github.com/didisouzacosta/sentinel-js/compare/0.1.0...0.2.0
[0.1.0]: https://github.com/didisouzacosta/sentinel-js/releases/tag/0.1.0
