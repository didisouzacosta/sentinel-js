# Sentinel JS

Our own JavaScript SDK for sending errors from server applications (Node, Deno and Cloudflare Workers) to [Sentinel](https://github.com/didisouzacosta/sentinel-lab). It has no dependency on any `@sentry/*` package, or on any other library. It is the server-side counterpart of [SentinelKit](https://github.com/didisouzacosta/sentinel-ios), the iOS SDK.

> **Status: phase 0 (repository).** The package skeleton loads in Node, Deno and workerd, and CI runs on all three. The SDK itself starts in phase 1. The plan, with decisions, requirements, acceptance criteria and phases, is in [`docs/plano-sdk-js.md`](docs/plano-sdk-js.md).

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
