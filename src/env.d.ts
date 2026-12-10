// Environment values that are not in wrangler.jsonc. The generated `worker-configuration.d.ts` holds the rest.
// This file is a global script (no imports or exports), so both interfaces below merge with the generated ones:
// `Cloudflare.Env` (used by `cloudflare:workers` and `cloudflare:test`) and the global `Env`.

interface TestAndLocalEnv {
  /**
   * "1" makes the AI_Client use a scripted stub instead of Workers AI. It is set in the workers test project and
   * in `.dev.vars` for an offline local demo. It is never set in production.
   */
  AI_STUB?: string;
}

declare namespace Cloudflare {
  interface Env extends TestAndLocalEnv {}
}

interface Env extends TestAndLocalEnv {}
