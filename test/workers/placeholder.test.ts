import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

// Placeholder that proves the "workers" project starts workerd with the bindings from wrangler.jsonc.
// Task 8.4 adds the real Worker tests.
describe("workers project", () => {
  it("loads the Wrangler vars and the test-only stub flag", () => {
    expect(env.MODEL_ID).toBe("@cf/meta/llama-3.3-70b-instruct-fp8-fast");
    expect(env.AI_STUB).toBe("1");
  });

  it("binds the Durable Objects and the Workflow", () => {
    expect(env.PlanAgent.idFromName("x")).toBeDefined();
    expect(env.BUDGET.idFromName("global")).toBeDefined();
    expect(env.REVIEW_WORKFLOW).toBeDefined();
  });

  it("runs the placeholder Worker, which answers 404 with the safety headers", async () => {
    const res = await exports.default.fetch("https://ctb.test/agents/anything");
    expect(res.status).toBe(404);
    expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(res.headers.get("Referrer-Policy")).toBe("no-referrer");
  });
});
