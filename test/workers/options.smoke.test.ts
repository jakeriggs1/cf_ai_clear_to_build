import { runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { getAgentByName } from "agents";
import { afterEach, describe, expect, it } from "vitest";

import { STALE_OPTION_TEXT } from "../../src/agent/plan-agent";
import type { PlanAgent } from "../../src/agent/plan-agent";
import { listDecisions, loadPlan } from "../../src/agent/store";
import { addDays } from "../../src/engine/dates";
import type { ClientState } from "../../src/shared/protocol";
import { formatDateShort } from "../../src/text/format";

// A quick check of applyOption in workerd, with the stub model (AI_STUB is "1"): after the sample email is applied,
// the transfer for VNL-2072 records one decision, adds TR-1 at Venlo and makes VNL-2072 Clear. options.test.ts has the
// full tests.
//
// The calls go through the Worker over a WebSocket, as the browser makes them, with a fresh Visitor_Id and a fresh
// CF-Connecting-IP from 2001:db8::/32 (the documentation range), so this file has its own buckets in both turn
// limiters (6 per visitor and 20 per IP a minute). It takes 4 turns: the route call and the change, options and fix
// explanations.

const BASE = "https://ctb.test";
const TRANSFER_ID = "transfer:RNO>VNL:OPT-SR8:56";

type Frame = { readonly type?: unknown; readonly id?: unknown; readonly result?: unknown };

function newIp(): string {
  const [a = 0, b = 0] = crypto.getRandomValues(new Uint16Array(2));
  return `2001:db8:${a.toString(16)}:${b.toString(16)}::1`;
}

const sockets: WebSocket[] = [];

afterEach(() => {
  for (const ws of sockets.splice(0)) {
    try {
      ws.close(1000, "done");
    } catch {
      // Already closed.
    }
  }
});

/** Opens a WebSocket to the visitor's Plan_Agent through the Worker and returns a function that calls a callable. */
async function openTab(visitorId: string): Promise<(method: string, args?: unknown) => Promise<unknown>> {
  const res = await exports.default.fetch(`${BASE}/agents/plan-agent/${visitorId}?_pk=${crypto.randomUUID()}`, {
    headers: { Upgrade: "websocket", Origin: BASE, "CF-Connecting-IP": newIp() },
  });
  expect(res.status).toBe(101);
  const ws = res.webSocket;
  if (ws === null) throw new Error("The upgrade response has no WebSocket");
  sockets.push(ws);
  const frames: Frame[] = [];
  ws.addEventListener("message", (event) => {
    if (typeof event.data === "string") frames.push(JSON.parse(event.data) as Frame);
  });
  ws.accept();

  return async (method, args) => {
    const id = crypto.randomUUID();
    ws.send(JSON.stringify({ type: "rpc", id, method, args: args === undefined ? [] : [args] }));
    const deadline = Date.now() + 10_000;
    for (;;) {
      const answer = frames.find((f) => f.type === "rpc" && f.id === id);
      if (answer !== undefined) return answer.result;
      if (Date.now() > deadline) throw new Error(`Timed out waiting for the answer to ${method}`);
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  };
}

function readState(stub: DurableObjectStub<PlanAgent>): Promise<ClientState> {
  return runInDurableObject(stub, (agent: PlanAgent) => JSON.parse(JSON.stringify(agent.state)) as ClientState);
}

describe("Fix options smoke", () => {
  it("applies the transfer for VNL-2072, records one decision, and makes VNL-2072 Clear", async () => {
    const visitorId = crypto.randomUUID();
    const stub = await getAgentByName(env.PlanAgent, visitorId);
    const call = await openTab(visitorId);

    expect(await call("loadSample", {})).toEqual({ ok: true });
    const { plan: header } = await readState(stub);
    const d0 = header?.d0 ?? "";
    expect(await call("sendMessage", { text: header?.sampleEmail ?? "" })).toEqual({ ok: true });
    const cardId = (await readState(stub)).pendingCard?.cardId ?? "";
    expect(await call("applyCard", { cardId })).toEqual({ ok: true });

    // VNL-2072 is Short, 6 days late; its best option ships 56 OPT-SR8 from Reno, and the dialog text says so.
    expect(await call("selectBuild", { buildId: "VNL-2072" })).toEqual({ ok: true });
    await runInDurableObject(stub, (agent: PlanAgent) => agent.whenIdle());
    const shown = await readState(stub);
    expect(shown.options?.items.map((o) => o.optionId)).toEqual([TRANSFER_ID, "first-in-line:VNL:OPT-SR8:VNL-2072"]);
    const arrival = formatDateShort(addDays(d0, 8));
    expect(shown.options?.items[0].confirmText).toBe(
      `Ship 56 OPT-SR8 from Reno to Venlo, arriving ${arrival}? VNL-2072 goes from 6 days late to on time, ` +
        "VNL-2071 from 9 to 1. No Reno build gets later.",
    );
    const renoBefore = await runInDurableObject(stub, (_agent: PlanAgent, ctx) =>
      loadPlan(ctx.storage.sql)?.stock.find((s) => s.partnerId === "RNO" && s.partId === "OPT-SR8"),
    );

    expect(await call("applyOption", { buildId: "VNL-2072", optionId: TRANSFER_ID })).toEqual({ ok: true });
    await runInDurableObject(stub, (agent: PlanAgent) => agent.whenIdle());

    const stored = await runInDurableObject(stub, (_agent: PlanAgent, ctx) => ({
      decisions: listDecisions(ctx.storage.sql),
      plan: loadPlan(ctx.storage.sql),
    }));
    expect(stored.decisions).toHaveLength(1);
    expect(stored.decisions[0]).toMatchObject({
      buildId: "VNL-2072",
      optionType: "transfer",
      details: {
        action: { type: "transfer", partId: "OPT-SR8", fromPartnerId: "RNO", toPartnerId: "VNL", qty: 56 },
        optionId: TRANSFER_ID,
        lotId: "TR-1",
      },
    });
    expect(stored.plan?.lots.find((l) => l.id === "TR-1")).toMatchObject({
      kind: "transfer",
      partId: "OPT-SR8",
      partnerId: "VNL",
      qtyOpen: 56,
      date: addDays(d0, 8),
    });
    const renoAfter = stored.plan?.stock.find((s) => s.partnerId === "RNO" && s.partId === "OPT-SR8");
    expect(renoAfter?.onHand).toBe((renoBefore?.onHand ?? 0) - 56);

    // Requirement 11.17, the panels, and the fix explanation.
    const state = await readState(stub);
    const row = (id: string) => state.board.find((r) => r.buildId === id);
    expect(row("VNL-2072")?.status).toBe("Clear");
    expect([row("VNL-2071")?.status, row("VNL-2071")?.daysLate]).toEqual(["Short", 1]);
    expect([row("VNL-2073")?.status, row("VNL-2073")?.daysLate]).toEqual(["Short", 2]);
    expect(row("RNO-1044")?.status).toBe("AtRisk");
    expect(state.selected?.status).toBe("Clear");
    expect(state.options).toBeNull();
    expect(state.lastChange?.builds.map((b) => b.buildId).sort()).toEqual(["VNL-2071", "VNL-2072"]);
    const decided = `Ship 56 OPT-SR8 from Reno to Venlo for VNL-2072, arriving ${arrival}.`;
    expect(state.memory.decisions.map((d) => d.text)).toEqual([decided]);
    expect(state.sinceReview?.events.at(-1)).toMatchObject({ kind: "decision", text: `Decided: ${decided}` });
    const usage = await stub.getUsage();
    expect(usage.recent.map((r) => r.kind)).toEqual(["route", "explain-change", "explain-options", "explain-fix"]);
    expect((await stub.getChat()).at(-1)).toMatchObject({ role: "assistant", kind: "explanation" });

    // The same option again no longer matches the plan: nothing more is written.
    expect(await call("applyOption", { buildId: "VNL-2072", optionId: TRANSFER_ID })).toEqual({
      ok: false,
      code: "STALE",
      message: STALE_OPTION_TEXT,
    });
    const decisionsAfter = await runInDurableObject(stub, (_agent: PlanAgent, ctx) => listDecisions(ctx.storage.sql));
    expect(decisionsAfter).toHaveLength(1);
  });
});
