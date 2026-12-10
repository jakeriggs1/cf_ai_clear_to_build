import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { getAgentByName } from "agents";
import { describe, expect, it } from "vitest";

import type { PlanAgent } from "../../src/agent/plan-agent";
import { addDays } from "../../src/engine/dates";

// A quick check of the chat pipeline's update path in workerd, with the stub model (AI_STUB is "1"): the sample email
// becomes a pending change card, and applying it makes the three Venlo builds Short. The calls go over Durable Object
// RPC, so there is no WebSocket connection and the per-IP turn key is "ip:none". Task 9.6 adds the full tests.
describe("Chat pipeline smoke", () => {
  it("reads the sample email into a change card and applies it", async () => {
    const stub = await getAgentByName(env.PlanAgent, crypto.randomUUID());
    expect(await stub.loadSample({})).toEqual({ ok: true });

    const { email, d0 } = await runInDurableObject(stub, (agent: PlanAgent) => ({
      email: agent.state.plan?.sampleEmail ?? "",
      d0: agent.state.plan?.d0 ?? "",
    }));
    expect(email).toContain("PO-4471");

    expect(await stub.sendMessage({ text: email })).toEqual({ ok: true });

    const card = await runInDurableObject(stub, (agent: PlanAgent) => agent.state.pendingCard);
    expect(card).not.toBeNull();
    expect(card).toMatchObject({ applyEnabled: true, checks: [], manual: false });
    expect(card?.changes).toEqual([
      {
        type: "lot_split",
        lot: { po: "PO-4471", part: "OPT-SR8", partner: "VNL" },
        splits: [
          { qty: 72, date: addDays(d0, 16) },
          { qty: 48, date: addDays(d0, 30) },
        ],
      },
    ]);
    expect(card?.lines).toHaveLength(1);
    expect(card?.lines[0]).toMatch(/^PO-4471, OPT-SR8, Lowmoor Systems \(Venlo\): 120 due .+ becomes 72 due .+ and 48/);

    expect(await stub.applyCard({ cardId: card?.cardId ?? "" })).toEqual({ ok: true });

    await runInDurableObject(stub, (agent: PlanAgent) => {
      const { state } = agent;
      const short = state.board
        .filter((r) => r.status === "Short")
        .map((r) => [r.buildId, r.daysLate])
        .sort();
      expect(short).toEqual([
        ["VNL-2071", 9],
        ["VNL-2072", 6],
        ["VNL-2073", 2],
      ]);
      expect(state.board.find((r) => r.buildId === "RNO-1044")?.status).toBe("AtRisk");
      expect(state.pendingCard).toBeNull();
      expect(state.lastChange?.builds.map((b) => b.buildId).sort()).toEqual(["VNL-2071", "VNL-2072", "VNL-2073"]);
      expect(state.ai.available).toBe(true);
      expect(state.busy).toBeNull();
    });

    const chat = await stub.getChat();
    expect(chat.map((m) => [m.role, m.kind])).toEqual([
      ["user", "update"],
      ["assistant", "card"],
      ["assistant", "explanation"],
    ]);
    expect(chat[1].meta?.cardId).toBe(card?.cardId);

    // The route call was charged to the visitor's ledger and settled, and to the global one.
    const usage = await stub.getUsage();
    expect(usage.calls).toBe(1);
    expect(usage.recent.map((r) => r.kind)).toEqual(["route"]);
    expect(usage.neurons).toBe(usage.recent[0].neurons);
    expect(usage.reserved).toBe(0);
    const global = await env.BUDGET.getByName("global").usage(usage.day);
    expect(global.committed).toBeGreaterThanOrEqual(usage.neurons);
  });
});
