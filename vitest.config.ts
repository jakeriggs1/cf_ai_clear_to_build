import { cloudflareTest } from "@cloudflare/vitest-plugin";
import agents from "agents/vite";
import { defineConfig } from "vitest/config";

export default defineConfig({
  // The Agents SDK plugin adds the TC39 decorator transform that Vite's own transpiler lacks, so `@callable()`
  // works in tests. Both projects inherit it.
  plugins: [agents()],
  test: {
    projects: [
      {
        extends: true,
        test: {
          name: "unit",
          environment: "node",
          include: ["test/unit/**/*.test.ts"],
        },
      },
      {
        extends: true,
        plugins: [
          cloudflareTest({
            wrangler: { configPath: "./wrangler.jsonc" },
            // Tests never reach Cloudflare. Without remote bindings, any call on the AI binding rejects at once
            // with "Binding AI needs to be run remotely", and the app uses its scripted stub because AI_STUB is "1".
            remoteBindings: false,
            miniflare: {
              bindings: { AI_STUB: "1" },
              // Test-only. `exports.default.fetch` skips the static asset router, so the Worker tests fetch static
              // files through this binding, which reaches the same asset worker and applies public/_headers.
              assets: { directory: "./public", binding: "TEST_ASSETS" },
            },
          }),
        ],
        test: {
          name: "workers",
          include: ["test/workers/**/*.test.ts"],
          // The first request into the Worker loads the Agents SDK in workerd, which took over 5 s on a cold run.
          testTimeout: 30_000,
          hookTimeout: 30_000,
        },
      },
    ],
  },
});
