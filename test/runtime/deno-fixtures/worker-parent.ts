// The SDK runs inside the worker only. Without the SDK, a worker crash reaches
// the parent and Deno exits with code 1; with it, the same must happen.
const worker = new Worker(new URL('./worker-crash.ts', import.meta.url), { type: 'module' });
worker.postMessage(Deno.args[0]);
