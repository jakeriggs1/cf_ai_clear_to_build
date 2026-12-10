import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { getAgentByName } from "agents";
import { describe, expect, it } from "vitest";

import type { PlanAgent } from "../../src/agent/plan-agent";
import { todayUtc } from "../../src/shared/clock";

// A quick check that the Plan_Agent runs in workerd: its callables reach SQLite, the engine and the synced state.
// plan-agent.test.ts has the full integration tests.
describe("Plan_Agent smoke", () => {
  it("loads the sample into a fresh visitor's state, and asks before replacing it", async () => {
    const stub = await getAgentByName(env.PlanAgent, crypto.randomUUID());

    expect(await stub.loadSample({})).toEqual({ ok: true });
    expect(await stub.loadSample({})).toMatchObject({ ok: false, code: "BAD_INPUT" });

    await runInDurableObject(stub, (agent: PlanAgent) => {
      const { state } = agent;
      expect(state.plan?.asOf).toBe(todayUtc());
      expect(state.board).toHaveLength(8);
      expect(state.board.filter((r) => r.status === "AtRisk").map((r) => r.buildId)).toEqual(["RNO-1044"]);
      expect(state.sinceReview?.builds.map((b) => b.buildId)).toEqual(["RNO-1044"]);
      expect(state.busy).toBeNull();
    });
  });
});
