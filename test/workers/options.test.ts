import { runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { getAgentByName } from "agents";
import { afterEach, describe, expect, it } from "vitest";

import { STALE_OPTION_TEXT } from "../../src/agent/plan-agent";
import type { PlanAgent } from "../../src/agent/plan-agent";
import { inTransaction, listDecisions, loadPlan, savePlan } from "../../src/agent/store";
import { OPTIONS_NOTE } from "../../src/agent/view";
import { addDays } from "../../src/engine/dates";
import type { IsoDate } from "../../src/engine/dates";
import type { Plan } from "../../src/engine/types";
import type { Ack, ClientState } from "../../src/shared/protocol";
import { formatDateShort } from "../../src/text/format";

// Integration tests for the fix options in the Plan_Agent, run in workerd with the stub model (AI_STUB is "1")
// (Requirements 11.10 and 11.14 to 11.17). options.smoke.test.ts covers applying the transfer for VNL-2072 end to end:
// its decision row, the TR-1 lot, Reno's stock, the four headline statuses, the panels and STALE on a second apply.
// These tests cover the rest: the option list and its effects, first in line, the dates after the transfer, the
// no-fix reasons, the refusals, and the options recalculated after a fix.
//
// How the tests reach the agent:
// - Each test has its own Visitor_Id. Load sample, plan edits and every read of the state and SQLite storage go over
//   Durable Object RPC (`getAgentByName` and `runInDurableObject`).
// - Every callable that can take a model turn goes over a WebSocket through the Worker, as the browser sends it, with
//   a fresh CF-Connecting-IP from 2001:db8::/32 (the documentation range), so each test has its own per-IP bucket.
// - Each explanation is a turn (6 a minute per visitor). The tests that send the sample email take 3 or 4 turns: the
//   route call and the change, options and fix explanations. The others edit the plan through the store and take 2 at
//   most. A Short build with no option, or a build that isn't Short, takes none.

type PlanStub = DurableObjectStub<PlanAgent>;

const BASE = "https://ctb.test";
const OK: Ack = { ok: true };

const TRANSFER_ID = "transfer:RNO>VNL:OPT-SR8:56";
const FIRST_IN_LINE_ID = "first-in-line:VNL:OPT-SR8:VNL-2072";

// ---------------------------------------------------------------------------------------------------------------
// Tabs and visitors
// ---------------------------------------------------------------------------------------------------------------

function newIp(): string {
  const [a = 0, b = 0, c = 0] = crypto.getRandomValues(new Uint16Array(3));
  return `2001:db8:${a.toString(16)}:${b.toString(16)}::${c.toString(16)}`;
}

async function until<T>(read: () => T | undefined, label: string, timeoutMs = 15_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = read();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

type Frame = { readonly type?: unknown; readonly id?: unknown; readonly success?: unknown; readonly result?: unknown };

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

interface Visitor {
  readonly stub: PlanStub;
  /** Calls a callable over the visitor's tab with one argument, the way AgentClient's `call` does. */
  call(method: string, arg?: unknown): Promise<Ack>;
  /** The load day plus `n` days. Only set once the sample is loaded. */
  d(n: number): IsoDate;
}

/** A fresh visitor with one tab on its own IP, and the sample loaded unless `load` is false. */
async function newVisitor(load = true): Promise<Visitor> {
  const id = crypto.randomUUID();
  const stub = await getAgentByName(env.PlanAgent, id);
  if (load) expect(await stub.loadSample({})).toEqual(OK);

  const res = await exports.default.fetch(`${BASE}/agents/plan-agent/${id}?_pk=${crypto.randomUUID()}`, {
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
  await until(() => frames.find((f) => f.type === "cf_agent_state"), "the state sent on connect");

  const d0 = load ? ((await readState(stub)).plan?.d0 ?? "") : "";
  return {
    stub,
    d: (n) => addDays(d0, n),
    async call(method, arg) {
      const rpcId = crypto.randomUUID();
      ws.send(JSON.stringify({ type: "rpc", id: rpcId, method, args: arg === undefined ? [] : [arg] }));
      const answer = await until(() => frames.find((f) => f.type === "rpc" && f.id === rpcId), `the answer to ${method}`);
      expect(answer.success, `${method} threw`).toBe(true);
      return answer.result as Ack;
    },
  };
}

function readState(stub: PlanStub): Promise<ClientState> {
  return runInDurableObject(stub, (agent: PlanAgent) => JSON.parse(JSON.stringify(agent.state)) as ClientState);
}

/** Waits for the explanations still streaming in the background. */
function idle(stub: PlanStub): Promise<void> {
  return runInDurableObject(stub, (agent: PlanAgent) => agent.whenIdle());
}

/** The stored plan and decisions. */
function stored(stub: PlanStub) {
  return runInDurableObject(stub, (_agent: PlanAgent, ctx) => ({
    plan: loadPlan(ctx.storage.sql),
    decisions: listDecisions(ctx.storage.sql),
  }));
}

/** A build's status and promised days late on the board. */
function headline(state: ClientState, buildId: string): [string | undefined, number | null | undefined] {
  const row = state.board.find((r) => r.buildId === buildId);
  return [row?.status, row?.daysLate];
}

/** Each Reno build's status, earliest start and days late, in both views when they differ. */
function renoStarts(state: ClientState): unknown[] {
  return state.board
    .filter((r) => r.partnerId === "RNO")
    .map((r) => ({
      buildId: r.buildId,
      status: r.status,
      earliestStart: r.earliestStart,
      daysLate: r.daysLate,
      views: r.views === null ? null : [r.views.promised.earliestStart, r.views.likely.earliestStart],
    }));
}

/** Sends the sample email over the tab and applies its change card: VNL-2071, VNL-2072 and VNL-2073 turn Short. */
async function applySampleEmail(v: Visitor): Promise<void> {
  const email = (await readState(v.stub)).plan?.sampleEmail ?? "";
  expect(await v.call("sendMessage", { text: email })).toEqual(OK);
  await idle(v.stub);
  const cardId = (await readState(v.stub)).pendingCard?.cardId ?? "";
  expect(await v.call("applyCard", { cardId })).toEqual(OK);
  await idle(v.stub);
}

/**
 * Edits the stored plan without a model turn: all 120 of PO-4471 arrive on D+16 (the sample email without its split),
 * so VNL-2071, VNL-2072 and VNL-2073 are Short, 9, 6 and 2 days late. `renoOptics` sets Reno's OPT-SR8 on hand.
 */
async function moveOpticsLot(v: Visitor, renoOptics?: number): Promise<void> {
  const date = v.d(16);
  await runInDurableObject(v.stub, (_agent: PlanAgent, ctx) => {
    const sql = ctx.storage.sql;
    const plan = loadPlan(sql);
    if (plan === null) throw new Error("No plan after Load sample");
    const changed: Plan = {
      ...plan,
      lots: plan.lots.map((l) => (l.id === "PO-4471" ? { ...l, date } : l)),
      stock: plan.stock.map((s) =>
        renoOptics !== undefined && s.partnerId === "RNO" && s.partId === "OPT-SR8" ? { ...s, onHand: renoOptics } : s,
      ),
    };
    inTransaction(ctx.storage, () => savePlan(sql, changed));
  });
}

// ---------------------------------------------------------------------------------------------------------------
// The sample's options for VNL-2072
// ---------------------------------------------------------------------------------------------------------------

describe("The fix options for VNL-2072 after the sample email (Requirement 11.16)", () => {
  it("shows the transfer then first in line, with each option's effects and confirm text", async () => {
    const v = await newVisitor();
    await applySampleEmail(v);
    expect(await v.call("selectBuild", { buildId: "VNL-2072" })).toEqual(OK);
    await idle(v.stub);

    const { selected, options } = await readState(v.stub);
    expect(selected).toMatchObject({ buildId: "VNL-2072", status: "Short", optionsNote: null });
    expect(options?.buildId).toBe("VNL-2072");
    expect(options?.noFixReason).toBeUndefined();
    const items = options?.items ?? [];
    expect(items.map((o) => o.optionId)).toEqual([TRANSFER_ID, FIRST_IN_LINE_ID]);
    const [transfer, firstInLine] = items;

    const arrival = formatDateShort(v.d(8));
    expect(transfer).toMatchObject({
      rank: 1,
      type: "transfer",
      typeLabel: "Transfer",
      title: `Ship 56 OPT-SR8 from Reno, arriving ${arrival}`,
      shipment: true,
      selectedOnTime: true,
    });
    // VNL-2072 6 to 0 and VNL-2071 9 to 1. VNL-2073 stays 2 days late, so it is not listed.
    expect(transfer.effects).toEqual([
      {
        buildId: "VNL-2072",
        before: { status: "Short", statusLabel: "Short", daysLate: 6, daysLateLabel: "6 days late" },
        after: { status: "Clear", statusLabel: "Clear", daysLate: 0, daysLateLabel: "on time" },
      },
      {
        buildId: "VNL-2071",
        before: { status: "Short", statusLabel: "Short", daysLate: 9, daysLateLabel: "9 days late" },
        after: { status: "Short", statusLabel: "Short", daysLate: 1, daysLateLabel: "1 day late" },
      },
    ]);
    expect(transfer.confirmText).toBe(
      `Ship 56 OPT-SR8 from Reno to Venlo, arriving ${arrival}? VNL-2072 goes from 6 days late to on time, ` +
        "VNL-2071 from 9 to 1. No Reno build gets later.",
    );

    expect(firstInLine).toMatchObject({
      rank: 2,
      type: "first_in_line",
      typeLabel: "First in line",
      title: "Put VNL-2072 first in line for OPT-SR8 in Venlo",
      shipment: false,
      selectedOnTime: true,
    });
    expect(firstInLine.effects).toEqual([
      {
        buildId: "VNL-2072",
        before: { status: "Short", statusLabel: "Short", daysLate: 6, daysLateLabel: "6 days late" },
        after: { status: "Clear", statusLabel: "Clear", daysLate: 0, daysLateLabel: "on time" },
      },
    ]);
    expect(firstInLine.confirmText).toBe(
      "Put VNL-2072 first in line for OPT-SR8 in Venlo? VNL-2072 goes from 6 days late to on time. " +
        "Nothing else changes.",
    );
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Applying an option
// ---------------------------------------------------------------------------------------------------------------

describe("Applying a fix option (Requirements 11.14, 11.15 and 11.17)", () => {
  it("applies first in line for VNL-2072: one decision, rank 1 at Venlo, VNL-2072 Clear and the others unchanged", async () => {
    const v = await newVisitor();
    await applySampleEmail(v);
    expect(await v.call("selectBuild", { buildId: "VNL-2072" })).toEqual(OK);
    await idle(v.stub);
    const before = await stored(v.stub);

    const t0 = Date.now();
    expect(await v.call("applyOption", { buildId: "VNL-2072", optionId: FIRST_IN_LINE_ID })).toEqual(OK);
    const t1 = Date.now();
    await idle(v.stub);

    const after = await stored(v.stub);
    expect(after.decisions).toHaveLength(1);
    const [decision] = after.decisions;
    expect(decision).toMatchObject({ buildId: "VNL-2072", optionType: "first_in_line" });
    expect(decision.details).toEqual({
      action: { type: "first_in_line", partnerId: "VNL", partId: "OPT-SR8", order: ["VNL-2072"] },
      optionId: FIRST_IN_LINE_ID,
    });
    expect(decision.createdAt).toBeGreaterThanOrEqual(t0);
    expect(decision.createdAt).toBeLessThanOrEqual(t1);

    // The rank is stored, and nothing ships: the stock and the lots are as they were.
    expect(after.plan?.firstInLine).toEqual([{ partnerId: "VNL", partId: "OPT-SR8", buildId: "VNL-2072", rank: 1 }]);
    expect(after.plan?.stock).toEqual(before.plan?.stock);
    expect(after.plan?.lots).toEqual(before.plan?.lots);

    const state = await readState(v.stub);
    expect(headline(state, "VNL-2072")).toEqual(["Clear", 0]);
    expect(headline(state, "VNL-2071")).toEqual(["Short", 9]);
    expect(headline(state, "VNL-2073")).toEqual(["Short", 2]);
    expect(state.lastChange?.builds.map((b) => b.buildId)).toEqual(["VNL-2072"]);

    // The options are recalculated: VNL-2072 is Clear now, so it has none and the detail shows the note.
    expect(state.selected).toMatchObject({ buildId: "VNL-2072", status: "Clear", optionsNote: OPTIONS_NOTE });
    expect(state.options).toBeNull();

    const text = "Put VNL-2072 first in line for OPT-SR8 in Venlo.";
    expect(state.memory.decisions).toEqual([
      {
        decisionId: decision.id,
        at: decision.createdAt,
        atLabel: expect.any(String),
        buildId: "VNL-2072",
        type: "first_in_line",
        typeLabel: "First in line",
        text,
      },
    ]);
    expect(state.sinceReview?.events.at(-1)).toEqual({
      kind: "decision",
      decisionId: decision.id,
      at: decision.createdAt,
      atLabel: expect.any(String),
      buildId: "VNL-2072",
      text: `Decided: ${text}`,
    });
  });

  it("after the transfer, VNL-2071 lands at AMS-H1 on D+20, no Reno build moves, and the panel lists the changes", async () => {
    const v = await newVisitor();
    await applySampleEmail(v);
    const renoBefore = renoStarts(await readState(v.stub));
    expect(await v.call("selectBuild", { buildId: "VNL-2072" })).toEqual(OK);
    await idle(v.stub);
    expect(await v.call("applyOption", { buildId: "VNL-2072", optionId: TRANSFER_ID })).toEqual(OK);
    await idle(v.stub);

    // options.smoke.test.ts pins the statuses and days late of Requirement 11.17. These are the dates behind them.
    const state = await readState(v.stub);
    const row = (id: string) => state.board.find((r) => r.buildId === id);
    expect(row("VNL-2072")).toMatchObject({ daysLate: 0, earliestStart: v.d(12), projectedSiteDate: v.d(22) });
    expect(row("VNL-2071")).toMatchObject({
      status: "Short",
      gatingPart: "OPT-SR8",
      earliestStart: v.d(10),
      siteDate: v.d(19),
      projectedSiteDate: v.d(20),
      projectedSiteDateLabel: formatDateShort(v.d(20)),
    });
    expect(row("VNL-2073")).toMatchObject({ earliestStart: v.d(18), projectedSiteDate: v.d(28) });
    // No Reno build gets later. RNO-1043's gating part does move from SW-SPN to OPT-SR8: with 56 fewer on hand, its
    // optics are covered by PO-4475 on D+18, still in time for its start on D+22.
    expect(renoStarts(state)).toEqual(renoBefore);

    // Against the last review, when all 8 were Clear: VNL-2072 is back to Clear, so it is not listed.
    const since = state.sinceReview;
    expect(since?.builds.map((b) => b.buildId)).toEqual(["RNO-1044", "VNL-2071", "VNL-2073"]);
    expect(since?.builds.find((b) => b.buildId === "VNL-2071")).toMatchObject({
      before: { status: "Clear", daysLate: 0, projectedSiteDate: v.d(19) },
      after: { status: "Short", daysLate: 1, projectedSiteDate: v.d(20) },
    });
    // The applied email, then the decision.
    expect(since?.events.slice(-2).map((e) => e.kind)).toEqual(["change", "decision"]);
    expect(since?.events.at(-1)).toMatchObject({ kind: "decision", buildId: "VNL-2072" });
  });

  it("records the decision with its time and recalculates the options of a build that stays Short", async () => {
    const v = await newVisitor();
    await moveOpticsLot(v);
    expect(await v.call("selectBuild", { buildId: "VNL-2071" })).toEqual(OK);
    await idle(v.stub);

    // VNL-2071 needs 64 optics by D+7 and Venlo has 40, so the one option ships 24 from Reno, arriving D+8.
    const optionId = "transfer:RNO>VNL:OPT-SR8:24";
    const shown = await readState(v.stub);
    expect(shown.options?.items.map((o) => o.optionId)).toEqual([optionId]);
    expect(shown.options?.items[0].effects.map((e) => [e.buildId, e.before.daysLate, e.after.daysLate])).toEqual([
      ["VNL-2071", 9, 1],
    ]);

    const t0 = Date.now();
    expect(await v.call("applyOption", { buildId: "VNL-2071", optionId })).toEqual(OK);
    const t1 = Date.now();
    await idle(v.stub);

    const { decisions } = await stored(v.stub);
    expect(decisions).toHaveLength(1);
    expect(decisions[0]).toMatchObject({
      buildId: "VNL-2071",
      optionType: "transfer",
      details: { optionId, lotId: "TR-1" },
    });
    expect(decisions[0].createdAt).toBeGreaterThanOrEqual(t0);
    expect(decisions[0].createdAt).toBeLessThanOrEqual(t1);

    // VNL-2071 is 1 day late now. Another 24 would arrive on the same day, so no option is left, and the panel says so.
    const state = await readState(v.stub);
    expect(headline(state, "VNL-2071")).toEqual(["Short", 1]);
    const reason =
      "would not make VNL-2071 any less late, and no lower-priority build is ahead of VNL-2071 for OPT-SR8.";
    expect(state.options).toEqual({
      buildId: "VNL-2071",
      items: [],
      noFixReason: `Shipping 24 OPT-SR8 from RNO ${reason}`,
      noFixText: `No fix found: shipping 24 OPT-SR8 from RNO ${reason}`,
    });
    expect(state.memory.decisions.map((d) => [d.decisionId, d.at])).toEqual([[decisions[0].id, decisions[0].createdAt]]);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// No options
// ---------------------------------------------------------------------------------------------------------------

describe("Builds with no fix option (Requirements 6.5 and 11.10)", () => {
  it("shows no options for a build that is not Short, only the note", async () => {
    const v = await newVisitor();
    for (const [buildId, status] of [
      ["VNL-2074", "Clear"],
      ["RNO-1044", "AtRisk"],
    ] as const) {
      expect(await v.call("selectBuild", { buildId })).toEqual(OK);
      await idle(v.stub);
      const state = await readState(v.stub);
      expect(state.selected).toMatchObject({ buildId, status, optionsNote: OPTIONS_NOTE });
      expect(state.options).toBeNull();
    }
    expect((await v.stub.getUsage()).recent).toEqual([]);
  });

  it("says why when no lane or stock helps a Short build", async () => {
    const v = await newVisitor();
    // VNL-2071 is first in Venlo's claim order and 24 optics short by its need date. Reno keeps only 23.
    await moveOpticsLot(v, 23);
    expect(await v.call("selectBuild", { buildId: "VNL-2071" })).toEqual(OK);
    await idle(v.stub);

    const state = await readState(v.stub);
    expect(headline(state, "VNL-2071")).toEqual(["Short", 9]);
    expect(state.selected).toMatchObject({ buildId: "VNL-2071", status: "Short", optionsNote: null });
    expect(state.options).toEqual({
      buildId: "VNL-2071",
      items: [],
      noFixReason: "No other partner has 24 OPT-SR8 on hand, and no lower-priority build is ahead of VNL-2071 for OPT-SR8.",
      noFixText:
        "No fix found: no other partner has 24 OPT-SR8 on hand, and no lower-priority build is ahead of VNL-2071 " +
        "for OPT-SR8.",
    });
    // With nothing to explain, no model call is made.
    expect((await v.stub.getUsage()).recent).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Refusals
// ---------------------------------------------------------------------------------------------------------------

describe("applyOption refusals", () => {
  it("refuses with NO_PLAN before the sample is loaded, then UNKNOWN_BUILD for a build not in the plan", async () => {
    const v = await newVisitor(false);
    expect(await v.call("applyOption", { buildId: "VNL-2072", optionId: TRANSFER_ID })).toEqual({
      ok: false,
      code: "NO_PLAN",
      message: "There is no plan yet. Load the sample first.",
    });

    expect(await v.stub.loadSample({})).toEqual(OK);
    expect(await v.call("applyOption", { buildId: "VNL-9999", optionId: TRANSFER_ID })).toEqual({
      ok: false,
      code: "UNKNOWN_BUILD",
      message: "That build is not in the plan.",
    });
    expect((await stored(v.stub)).decisions).toEqual([]);
  });

  it("refuses an option id that is not among the build's options with STALE, and writes nothing", async () => {
    const v = await newVisitor();
    await moveOpticsLot(v);
    expect(await v.call("selectBuild", { buildId: "VNL-2072" })).toEqual(OK);
    await idle(v.stub);
    expect((await readState(v.stub)).options?.items.map((o) => o.optionId)).toEqual([TRANSFER_ID, FIRST_IN_LINE_ID]);
    const before = await stored(v.stub);

    expect(await v.call("applyOption", { buildId: "VNL-2072", optionId: "transfer:RNO>VNL:OPT-SR8:55" })).toEqual({
      ok: false,
      code: "STALE",
      message: STALE_OPTION_TEXT,
    });
    await idle(v.stub);

    expect(await stored(v.stub)).toEqual(before);
    const state = await readState(v.stub);
    expect(state.options?.items.map((o) => o.optionId)).toEqual([TRANSFER_ID, FIRST_IN_LINE_ID]);
    expect(state.lastChange).toBeNull();
    // Only the options explanation was asked for; no fix explanation followed.
    expect((await v.stub.getUsage()).recent.map((r) => r.kind)).toEqual(["explain-options"]);
  });

  it("refuses with BUSY while another action is running, and applies the same option once it is done", async () => {
    const v = await newVisitor();
    await moveOpticsLot(v);
    const before = await stored(v.stub);

    // sendMessage, applyCard and Load sample set `busy` while they run. Setting it here stands in for one of them.
    await runInDurableObject(v.stub, (agent: PlanAgent) => agent.setState({ ...agent.state, busy: "thinking" }));
    expect(await v.call("applyOption", { buildId: "VNL-2072", optionId: TRANSFER_ID })).toEqual({
      ok: false,
      code: "BUSY",
      message: "Another action is still running. Try again in a moment.",
    });
    expect(await stored(v.stub)).toEqual(before);

    await runInDurableObject(v.stub, (agent: PlanAgent) => agent.setState({ ...agent.state, busy: null }));
    expect(await v.call("applyOption", { buildId: "VNL-2072", optionId: TRANSFER_ID })).toEqual(OK);
    await idle(v.stub);
    expect((await stored(v.stub)).decisions).toMatchObject([{ buildId: "VNL-2072", optionType: "transfer" }]);
  });
});
