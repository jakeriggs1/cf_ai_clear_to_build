import { runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { getAgentByName } from "agents";
import { afterEach, describe, expect, it, vi } from "vitest";

import { connectionIpHash, SAMPLE_REVIEW_ID } from "../../src/agent/plan-agent";
import type { PlanAgent } from "../../src/agent/plan-agent";
import {
  addCallRecord,
  addChatMessage,
  getMeta,
  getUsageRow,
  insertCard,
  insertDecision,
  KEPT_ON_RESET,
  listCallRecords,
  listCards,
  listChat,
  listDecisions,
  listReviews,
  loadPlan,
  putUsageRow,
  savePlan,
  STORE_TABLES,
} from "../../src/agent/store";
import type { CallRecord } from "../../src/agent/store";
import { initialClientState, OPTIONS_NOTE } from "../../src/agent/view";
import { applyOption } from "../../src/engine/apply";
import { addDays } from "../../src/engine/dates";
import type { Plan } from "../../src/engine/types";
import { buildSample } from "../../src/sample/sample";
import { hashIp } from "../../src/shared/ip-hash";
import type { ClientState } from "../../src/shared/protocol";

// Integration tests for the Plan_Agent core in src/agent/plan-agent.ts (Requirements 1.5, 2.7, 2.9, 15.1, 15.2,
// 17.8 and 23.5). Each test reaches the agent in one or both of two ways:
//
// - Durable Object RPC: `getAgentByName(env.PlanAgent, id)` returns a stub whose methods are the callables, and
//   `runInDurableObject` runs a function inside the instance to read its state and SQLite storage.
// - The Worker: `exports.default.fetch` with a WebSocket upgrade to /agents/plan-agent/{id}, the URL the browser's
//   AgentClient opens. The test then speaks the Agents SDK's wire protocol, checked against agents 0.35.1:
//     server to client, on connect:  {"type":"cf_agent_identity","name":id,"agent":"plan-agent","stateFollows":true}
//                                     then {"type":"cf_agent_state","state":...}, then cf_agent_mcp_servers
//     server to client, on a change: {"type":"cf_agent_state","state":...} to every connection
//     client to server, a callable:  {"type":"rpc","id":...,"method":...,"args":[...]}
//     server to caller, its answer:  {"type":"rpc","id":...,"success":true,"done":true,"result":...}
//                                     or {"type":"rpc","id":...,"success":false,"error":...}
//     client to server, setState:    {"type":"cf_agent_state","state":...}
//     server to that client, refused: {"type":"cf_agent_state_error","error":"State update rejected"}
//
// Every Worker request sets its own `CF-Connecting-IP` from 2001:db8::/32, the documentation range, so the real
// per-IP limiter (120 requests a minute) never refuses one, except the no-IP-stored test, which needs a known IPv4.

const BASE = "https://ctb.test";

type PlanStub = DurableObjectStub<PlanAgent>;

/** The tables Reset and Load sample empty: the plan, the lot date history, the cards, decisions, reviews and chat. */
const CLEARED_TABLES = [
  "ctb_partners",
  "ctb_lanes",
  "ctb_suppliers",
  "ctb_parts",
  "ctb_rack_types",
  "ctb_bom_lines",
  "ctb_builds",
  "ctb_stock",
  "ctb_lots",
  "ctb_receipts",
  "ctb_first_in_line",
  "ctb_lot_date_history",
  "ctb_cards",
  "ctb_decisions",
  "ctb_reviews",
  "ctb_chat_messages",
] as const;

/** The sample's build ids, in board order. */
const BUILD_IDS = [
  "RNO-1041",
  "RNO-1042",
  "RNO-1043",
  "RNO-1044",
  "VNL-2071",
  "VNL-2072",
  "VNL-2073",
  "VNL-2074",
];

function newIp(): string {
  const [a = 0, b = 0] = crypto.getRandomValues(new Uint16Array(2));
  return `2001:db8:${a.toString(16)}:${b.toString(16)}::1`;
}

function agentUrl(visitorId: string): string {
  return `${BASE}/agents/plan-agent/${visitorId}`;
}

function planAgent(visitorId: string): Promise<PlanStub> {
  return getAgentByName(env.PlanAgent, visitorId);
}

/** A copy of the agent's synced state, read inside its Durable Object. */
function readState(stub: PlanStub): Promise<ClientState> {
  return runInDurableObject(stub, (agent: PlanAgent) => JSON.parse(JSON.stringify(agent.state)) as ClientState);
}

function countRows(sql: SqlStorage, table: string): number {
  return sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`).one().n;
}

/** The row count of every ctb_ table but the meta row, and the meta row's plan flag. */
function storedRows(stub: PlanStub): Promise<{ counts: Record<string, number>; hasPlan: boolean }> {
  return runInDurableObject(stub, (_agent: PlanAgent, ctx) => {
    const sql = ctx.storage.sql;
    const counts: Record<string, number> = {};
    for (const table of STORE_TABLES) if (table !== "ctb_plan_meta") counts[table] = countRows(sql, table);
    return { counts, hasPlan: getMeta(sql).hasPlan };
  });
}

function zeroCounts(): Record<string, number> {
  return Object.fromEntries(STORE_TABLES.filter((t) => t !== "ctb_plan_meta").map((t) => [t, 0]));
}

/** Polls `read` until it returns a value, for frames that arrive on a socket after the call that caused them. */
async function until<T>(read: () => T | undefined, label: string, timeoutMs = 10_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = read();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

type Frame = { readonly type?: unknown; readonly [key: string]: unknown };
type StateFrame = { readonly type: "cf_agent_state"; readonly state: ClientState };
type RpcFrame = {
  readonly type: "rpc";
  readonly id: string;
  readonly success: boolean;
  readonly done?: boolean;
  readonly result?: unknown;
  readonly error?: string;
};

function isStateFrame(frame: Frame): frame is StateFrame {
  return frame.type === "cf_agent_state";
}

/** One browser tab: a WebSocket through the Worker, with every text frame it received, parsed. */
class Tab {
  readonly frames: Frame[] = [];
  private readonly ws: WebSocket;

  constructor(ws: WebSocket) {
    this.ws = ws;
    ws.addEventListener("message", (event) => {
      if (typeof event.data === "string") this.frames.push(JSON.parse(event.data) as Frame);
    });
    ws.accept();
  }

  send(frame: unknown): void {
    this.ws.send(JSON.stringify(frame));
  }

  /** Every state the tab has received, oldest first. */
  states(): ClientState[] {
    return this.frames.filter(isStateFrame).map((f) => f.state);
  }

  waitFor(match: (frame: Frame) => boolean, label: string): Promise<Frame> {
    return until(() => this.frames.find(match), label);
  }

  waitForState(match: (state: ClientState) => boolean, label: string): Promise<ClientState> {
    return until(() => this.states().find(match), label);
  }

  /** Calls a callable the way AgentClient's `call` does, and returns the server's answer frame. */
  async call(method: string, args: unknown[] = []): Promise<RpcFrame> {
    const id = crypto.randomUUID();
    this.send({ type: "rpc", id, method, args });
    return (await this.waitFor((f) => f.type === "rpc" && f.id === id, `the answer to ${method}`)) as RpcFrame;
  }

  close(): void {
    try {
      this.ws.close(1000, "done");
    } catch {
      // Already closed.
    }
  }
}

const openTabs: Tab[] = [];

afterEach(() => {
  for (const tab of openTabs.splice(0)) tab.close();
});

/** Opens a tab on the visitor's Plan_Agent through the Worker and waits for the state the SDK sends on connect. */
async function openTab(visitorId: string, ip: string = newIp()): Promise<Tab> {
  const res = await exports.default.fetch(`${agentUrl(visitorId)}?_pk=${crypto.randomUUID()}`, {
    headers: { Upgrade: "websocket", Origin: BASE, "CF-Connecting-IP": ip },
  });
  expect(res.status).toBe(101);
  const ws = res.webSocket;
  if (ws === null) throw new Error("The upgrade response has no WebSocket");
  const tab = new Tab(ws);
  openTabs.push(tab);
  await tab.waitFor(isStateFrame, "the state sent on connect");
  return tab;
}

const CONSOLE_METHODS = ["log", "info", "warn", "error", "debug"] as const;

function formatArg(arg: unknown): string {
  if (typeof arg === "string") return arg;
  if (arg instanceof Error) return `${arg.name}: ${arg.message}\n${arg.stack ?? ""}`;
  try {
    return JSON.stringify(arg) ?? String(arg);
  } catch {
    return String(arg);
  }
}

/** Runs `fn` with every console method captured and silenced, and returns the lines written. */
async function captureConsole(fn: () => Promise<void>): Promise<string[]> {
  const spies = CONSOLE_METHODS.map((name) => vi.spyOn(console, name).mockImplementation(() => undefined));
  try {
    await fn();
    return spies.flatMap((spy) => spy.mock.calls.map((args) => args.map(formatArg).join(" ")));
  } finally {
    for (const spy of spies) spy.mockRestore();
  }
}

/** A plan change Load sample with replace must undo: 9 racks on VNL-2074 and a first-in-line rank. */
function changedPlan(plan: Plan): Plan {
  const bigger: Plan = { ...plan, builds: plan.builds.map((b) => (b.id === "VNL-2074" ? { ...b, racks: 9 } : b)) };
  return applyOption(bigger, { type: "first_in_line", partnerId: "VNL", partId: "OPT-SR8", order: ["VNL-2072"] });
}

/** Writes a chat message, a pending card and a decision, so a test can see them deleted. */
function addHistory(sql: SqlStorage, now: number): void {
  addChatMessage(sql, { id: "m1", createdAt: now, role: "user", text: "Where is PO-4480?", kind: "question" });
  insertCard(sql, {
    id: "c1",
    createdAt: now,
    sourceText: "PO-4480 moves out a week.",
    changes: [{ type: "lot_date", lot: { po: "PO-4480" }, new_date: "2027-01-20" }],
    checks: [],
    status: "pending",
  });
  insertDecision(sql, {
    id: "dec-1",
    createdAt: now,
    buildId: "VNL-2072",
    optionType: "first_in_line",
    details: { order: ["VNL-2072"] },
  });
}

function callRecord(day: string): CallRecord {
  return { day, kind: "route", promptTokens: 1200, completionTokens: 90, neurons: 77, ms: 850, estimated: false };
}

// ---------------------------------------------------------------------------------------------------------------
// Isolation
// ---------------------------------------------------------------------------------------------------------------

describe("Two visitors are isolated (Requirements 1.5 and 23.5)", () => {
  it("through Durable Object RPC: one visitor's plan, chat and reset never reach the other", async () => {
    const a = await planAgent(crypto.randomUUID());
    const b = await planAgent(crypto.randomUUID());

    expect(await a.loadSample({})).toEqual({ ok: true });
    await runInDurableObject(a, (_agent: PlanAgent, ctx) => {
      addChatMessage(ctx.storage.sql, { id: "a1", createdAt: Date.now(), role: "user", text: "Hi", kind: "question" });
    });

    // B reads nothing of A's: an empty state, no chat, no stored plan rows, and A's builds are unknown to it.
    expect(await readState(b)).toEqual(initialClientState());
    expect(await b.getChat()).toEqual([]);
    expect(await b.selectBuild({ buildId: "RNO-1044" })).toMatchObject({ ok: false, code: "NO_PLAN" });
    expect(await storedRows(b)).toEqual({ counts: zeroCounts(), hasPlan: false });

    // B's reset leaves A's plan, state and chat as they were.
    const before = await storedRows(a);
    expect(before.hasPlan).toBe(true);
    expect(await b.reset()).toEqual({ ok: true });
    expect(await storedRows(a)).toEqual(before);
    expect((await readState(a)).board.map((r) => r.buildId)).toEqual(BUILD_IDS);
    expect((await a.getChat()).map((m) => m.text)).toEqual(["Hi"]);
  });

  it("through the Worker: each WebSocket reaches the Plan_Agent named by its id, and the two stay apart", async () => {
    const idA = crypto.randomUUID();
    const idB = crypto.randomUUID();
    const tabA = await openTab(idA);
    const tabB = await openTab(idB);
    expect(tabA.states()).toEqual([initialClientState()]);
    expect(tabB.states()).toEqual([initialClientState()]);

    expect(await tabA.call("loadSample", [{}])).toMatchObject({ success: true, result: { ok: true } });
    await tabA.waitForState((s) => s.board.length === 8, "A's loaded board");

    // The load reached the Durable Object named by A's id, and only that one.
    expect((await readState(await planAgent(idA))).board.map((r) => r.buildId)).toEqual(BUILD_IDS);
    const b = await planAgent(idB);
    expect(await readState(b)).toEqual(initialClientState());
    expect(await storedRows(b)).toEqual({ counts: zeroCounts(), hasPlan: false });
    // A round trip on B's socket, so any broadcast to it would have arrived first. It got none.
    expect(await tabB.call("getChat")).toMatchObject({ success: true, result: [] });
    expect(tabB.states()).toHaveLength(1);
    // A new tab on B, through the Worker, also gets an empty board.
    expect((await openTab(idB)).states()).toEqual([initialClientState()]);

    // A reset through B's socket leaves A alone: no new state reaches A's tab and A's plan is still stored.
    const statesOnA = tabA.states().length;
    const rowsOfA = await storedRows(await planAgent(idA));
    expect(await tabB.call("reset")).toMatchObject({ success: true, result: { ok: true } });
    expect(await tabA.call("getChat")).toMatchObject({ success: true, result: [] });
    expect(tabA.states()).toHaveLength(statesOnA);
    expect(await storedRows(await planAgent(idA))).toEqual(rowsOfA);
    expect((await readState(await planAgent(idA))).board).toHaveLength(8);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Load sample
// ---------------------------------------------------------------------------------------------------------------

describe("Load sample", () => {
  it("fills the board with 8 builds, RNO-1044 At risk, and lists RNO-1044 in the since-review panel", async () => {
    const stub = await planAgent(crypto.randomUUID());
    expect(await stub.loadSample({})).toEqual({ ok: true });

    const state = await readState(stub);
    const d0 = state.plan?.d0;
    if (d0 === null || d0 === undefined) throw new Error("The loaded plan has no load day");
    const d = (n: number): string => addDays(d0, n);
    expect(state.plan?.asOf).toBe(d0);
    expect(state.busy).toBeNull();

    expect(state.board.map((r) => [r.buildId, r.status])).toEqual(
      BUILD_IDS.map((id) => [id, id === "RNO-1044" ? "AtRisk" : "Clear"]),
    );
    expect(state.board.find((r) => r.buildId === "RNO-1044")).toMatchObject({
      statusLabel: "At risk",
      view: "likely",
      gatingPart: "PDU-3P",
      earliestStart: d(38),
      daysLate: 5,
      views: { promised: { earliestStart: d(33), daysLate: 0 }, likely: { earliestStart: d(38), daysLate: 5 } },
    });

    expect(state.sinceReview?.reviewDate).toBe(d(-7));
    expect(state.sinceReview?.builds.map((b) => b.buildId)).toEqual(["RNO-1044"]);
    expect(state.sinceReview?.builds[0]).toMatchObject({
      before: { status: "Clear", daysLate: 0 },
      after: { status: "AtRisk", daysLate: 5 },
    });
    expect(state.sinceReview?.events).toContainEqual(
      expect.objectContaining({
        kind: "lot_date",
        lotId: "PO-4480",
        from: d(20),
        to: d(27),
        changedOn: d(-3),
        dateNumber: 3,
      }),
    );
    expect(state.memory.lastReview?.date).toBe(d(-7));
  });

  it("refuses to replace a plan without replace: true, and with it replaces the plan and its history", async () => {
    const stub = await planAgent(crypto.randomUUID());
    expect(await stub.loadSample({})).toEqual({ ok: true });
    const d0 = (await readState(stub)).plan?.d0;
    if (d0 === null || d0 === undefined) throw new Error("The loaded plan has no load day");
    const sample = buildSample(d0);

    // Change the stored plan and add a chat message, a pending card, a decision and a day of AI usage.
    await runInDurableObject(stub, (_agent: PlanAgent, ctx) => {
      const sql = ctx.storage.sql;
      const plan = loadPlan(sql);
      if (plan === null) throw new Error("No plan after Load sample");
      savePlan(sql, changedPlan(plan));
      addHistory(sql, Date.now());
      putUsageRow(sql, { ledger: { day: d0, committed: 77, reserved: {} }, calls: 1 });
    });

    // Without replace, the plan stays as it is.
    expect(await stub.loadSample({})).toMatchObject({ ok: false, code: "BAD_INPUT" });
    await runInDurableObject(stub, (_agent: PlanAgent, ctx) => {
      expect(loadPlan(ctx.storage.sql)?.builds.find((b) => b.id === "VNL-2074")?.racks).toBe(9);
      expect(listChat(ctx.storage.sql, 10)).toHaveLength(1);
    });

    // With replace, the plan is the sample again, the history is the sample's, and the AI usage is kept.
    expect(await stub.loadSample({ replace: true })).toEqual({ ok: true });
    await runInDurableObject(stub, (_agent: PlanAgent, ctx) => {
      const sql = ctx.storage.sql;
      expect(loadPlan(sql)).toStrictEqual(sample.plan);
      expect(listChat(sql, 10)).toEqual([]);
      expect(listCards(sql)).toEqual([]);
      expect(listDecisions(sql)).toEqual([]);
      expect(listReviews(sql, 10).map((r) => [r.id, r.status])).toEqual([[SAMPLE_REVIEW_ID, "published"]]);
      expect(getUsageRow(sql, d0)).toEqual({ ledger: { day: d0, committed: 77, reserved: {} }, calls: 1 });
    });
    const state = await readState(stub);
    expect(state.board).toHaveLength(8);
    expect(state.sinceReview?.builds.map((b) => b.buildId)).toEqual(["RNO-1044"]);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Reset
// ---------------------------------------------------------------------------------------------------------------

describe("Reset (Requirements 2.7 and 2.9)", () => {
  it("empties every plan, history, card, decision, review and chat table and the state, keeps AI usage", async () => {
    // The cleared tables and the kept ones are all the tables there are.
    expect([...CLEARED_TABLES, ...KEPT_ON_RESET, "ctb_plan_meta"].sort()).toEqual([...STORE_TABLES].sort());

    const stub = await planAgent(crypto.randomUUID());
    expect(await stub.loadSample({})).toEqual({ ok: true });
    expect(await stub.selectBuild({ buildId: "RNO-1044" })).toEqual({ ok: true });
    const d0 = (await readState(stub)).plan?.d0;
    if (d0 === null || d0 === undefined) throw new Error("The loaded plan has no load day");
    const usage = { ledger: { day: d0, committed: 77, reserved: {} }, calls: 1 };

    // Fill every table: a first-in-line rank, a chat message, a card, a decision, a usage row and a call record.
    await runInDurableObject(stub, (_agent: PlanAgent, ctx) => {
      const sql = ctx.storage.sql;
      const plan = loadPlan(sql);
      if (plan === null) throw new Error("No plan after Load sample");
      savePlan(sql, changedPlan(plan));
      addHistory(sql, Date.now());
      putUsageRow(sql, usage);
      addCallRecord(sql, callRecord(d0));
      for (const table of STORE_TABLES) expect(countRows(sql, table), table).toBeGreaterThan(0);
    });

    expect(await stub.reset()).toEqual({ ok: true });

    await runInDurableObject(stub, (agent: PlanAgent, ctx) => {
      const sql = ctx.storage.sql;
      for (const table of CLEARED_TABLES) expect(countRows(sql, table), table).toBe(0);
      expect(getMeta(sql)).toMatchObject({ hasPlan: false, d0: null, loadedAt: null, scheduleId: null });
      expect(getUsageRow(sql, d0)).toEqual(usage);
      expect(listCallRecords(sql, 10)).toEqual([callRecord(d0)]);
      expect(JSON.parse(JSON.stringify(agent.state))).toEqual(initialClientState());
    });
    expect(await stub.getChat()).toEqual([]);
    expect(await stub.getUsage()).toMatchObject({
      day: d0,
      neurons: 77,
      reserved: 0,
      calls: 1,
      recent: [callRecord(d0)],
    });
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Live state
// ---------------------------------------------------------------------------------------------------------------

describe("Live state (Requirements 15, 15.1 and 15.2)", () => {
  it("refuses a state update sent by a client and leaves the server state as it was", async () => {
    const id = crypto.randomUUID();
    const writer = await openTab(id);
    const other = await openTab(id);
    expect(await writer.call("loadSample", [{}])).toMatchObject({ success: true, result: { ok: true } });
    await other.waitForState((s) => s.board.length === 8 && s.busy === null, "the loaded state on the other tab");

    const stub = await planAgent(id);
    const before = await readState(stub);
    const statesOnWriter = writer.states().length;
    const statesOnOther = other.states().length;

    // AgentClient.setState sends the whole state as a cf_agent_state frame. This one wipes the board.
    const forged: ClientState = { ...before, board: [], selected: null, busy: "loading" };
    const lines = await captureConsole(async () => {
      writer.send({ type: "cf_agent_state", state: forged });
      expect(await writer.waitFor((f) => f.type === "cf_agent_state_error", "the state error")).toEqual({
        type: "cf_agent_state_error",
        error: "State update rejected",
      });
    });
    expect(lines.join("\n")).toContain("The plan state can only be changed through the agent's actions.");

    // The state is unchanged on the server, and no tab got a new state; a round trip on each socket comes first.
    expect(await readState(stub)).toEqual(before);
    expect(await other.call("getChat")).toMatchObject({ success: true });
    expect(await writer.call("getChat")).toMatchObject({ success: true });
    expect(other.states()).toHaveLength(statesOnOther);
    expect(writer.states()).toHaveLength(statesOnWriter);
    expect((await storedRows(stub)).hasPlan).toBe(true);
  });

  it("sends the same new state to two tabs of one visitor, after a tab's call and after an RPC call", async () => {
    const id = crypto.randomUUID();
    const ip = newIp();
    const tab1 = await openTab(id, ip);
    const tab2 = await openTab(id, ip);

    // The connect sequence: the identity frame, then the current state.
    for (const tab of [tab1, tab2]) {
      expect(tab.frames[0]).toEqual({ type: "cf_agent_identity", name: id, agent: "plan-agent", stateFollows: true });
      expect(tab.frames[1]).toEqual({ type: "cf_agent_state", state: initialClientState() });
    }

    // Load sample from tab 1, as AgentClient's call does. Only tab 1 gets the answer; both get the state.
    const answer = await tab1.call("loadSample", [{}]);
    expect(answer).toEqual({ type: "rpc", id: answer.id, success: true, done: true, result: { ok: true } });
    const loaded1 = await tab1.waitForState((s) => s.board.length === 8, "the loaded board on tab 1");
    const loaded2 = await tab2.waitForState((s) => s.board.length === 8, "the loaded board on tab 2");
    expect(loaded2).toEqual(loaded1);
    expect(loaded1.busy).toBeNull();
    expect(loaded1).toEqual(await readState(await planAgent(id)));
    expect(tab2.frames.some((f) => f.type === "rpc")).toBe(false);
    // Both tabs also saw the busy state while the sample loaded.
    for (const tab of [tab1, tab2]) expect(tab.states().map((s) => s.busy)).toEqual([null, "loading", null]);

    // A call by Durable Object RPC reaches both tabs too.
    const stub = await planAgent(id);
    expect(await stub.selectBuild({ buildId: "RNO-1044" })).toEqual({ ok: true });
    const selected1 = await tab1.waitForState((s) => s.selected?.buildId === "RNO-1044", "the selection on tab 1");
    const selected2 = await tab2.waitForState((s) => s.selected?.buildId === "RNO-1044", "the selection on tab 2");
    expect(selected2).toEqual(selected1);
    expect(selected1).toEqual(await readState(stub));
  });
});

// ---------------------------------------------------------------------------------------------------------------
// No client IP stored or logged
// ---------------------------------------------------------------------------------------------------------------

/** The IP's common written forms, lowercased. */
function ipForms(ip: string): string[] {
  const octets = ip.split(".").map(Number);
  const hex = octets.map((o) => o.toString(16).padStart(2, "0")).join("");
  return [
    ip, // 203.0.113.7, also inside ::ffff:203.0.113.7
    octets.map((o) => String(o).padStart(3, "0")).join("."), // 203.000.113.007
    [...octets].reverse().join("."), // 7.113.0.203, reverse DNS order
    hex, // cb007107
    `${hex.slice(0, 4)}:${hex.slice(4)}`, // cb00:7107, as in ::ffff:cb00:7107
    String(octets.reduce((n, o) => n * 256 + o, 0)), // 3405803783
    btoa(ip).replace(/=+$/, "").toLowerCase(), // base64 of the dotted form
  ];
}

/** Every string, number and byte buffer inside a stored value. */
function leaves(value: unknown, out: unknown[] = []): unknown[] {
  if (value instanceof ArrayBuffer) out.push(value);
  else if (ArrayBuffer.isView(value)) {
    out.push(new Uint8Array(value.buffer, value.byteOffset, value.byteLength).slice().buffer);
  }
  else if (value instanceof Map) for (const [k, v] of value) leaves([k, v], out);
  else if (Array.isArray(value)) for (const v of value) leaves(v, out);
  else if (value !== null && typeof value === "object") for (const [k, v] of Object.entries(value)) leaves([k, v], out);
  else out.push(value);
  return out;
}

function hasBytes(haystack: Uint8Array, needle: readonly number[]): boolean {
  outer: for (let i = 0; i + needle.length <= haystack.length; i++) {
    for (let j = 0; j < needle.length; j++) if (haystack[i + j] !== needle[j]) continue outer;
    return true;
  }
  return false;
}

/** Whether a stored value holds the IP in any of its forms: as text, as a 32-bit number or as 4 raw bytes. */
function holdsIp(value: unknown, ip: string): boolean {
  const octets = ip.split(".").map(Number);
  const asNumber = octets.reduce((n, o) => n * 256 + o, 0);
  const inText = (text: string): boolean => ipForms(ip).some((form) => text.toLowerCase().includes(form));
  return leaves(value).some((leaf) => {
    if (typeof leaf === "string") return inText(leaf);
    if (typeof leaf === "number" || typeof leaf === "bigint") return Number(leaf) === asNumber;
    if (leaf instanceof ArrayBuffer) {
      const bytes = new Uint8Array(leaf);
      return hasBytes(bytes, octets) || inText(new TextDecoder().decode(bytes));
    }
    return false;
  });
}

describe("No client IP is stored or logged (Requirement 17.8)", () => {
  it("keeps no form of CF-Connecting-IP in any SQLite table, in the key-value store or in a log line", async () => {
    const ip = "203.0.113.7";
    const id = crypto.randomUUID();
    const ipHash = await hashIp(ip);
    // The scanner itself finds the IP written as mapped IPv6, as a number, in hex and as raw bytes.
    for (const sample of [`x ::ffff:${ip} x`, 3405803783, "::FFFF:CB00:7107", new Uint8Array([1, 203, 0, 113, 7])]) {
      expect(holdsIp(sample, ip), String(sample)).toBe(true);
    }

    const lines = await captureConsole(async () => {
      const tab = await openTab(id, ip);
      await openTab(id, ip);
      expect(await tab.call("loadSample", [{}])).toMatchObject({ success: true, result: { ok: true } });
      expect(await tab.call("selectBuild", [{ buildId: "RNO-1044" }])).toMatchObject({ result: { ok: true } });
      expect(await tab.call("getUsage")).toMatchObject({ success: true });
      // The error paths log too: a refused state write and an unknown method.
      tab.send({ type: "cf_agent_state", state: initialClientState() });
      await tab.waitFor((f) => f.type === "cf_agent_state_error", "the state error");
      expect(await tab.call("noSuchMethod")).toMatchObject({ success: false });
      // A plain HTTP request to the agent, which the SDK answers itself.
      const res = await exports.default.fetch(agentUrl(id), { headers: { "CF-Connecting-IP": ip } });
      await res.text();

      // Each connection keeps only the hash prefix of the IP.
      const stub = await planAgent(id);
      const kept = await runInDurableObject(stub, (agent: PlanAgent) =>
        Array.from(agent.getConnections()).map((c) => ({ state: c.state as unknown, ipHash: connectionIpHash(c) })),
      );
      expect(kept).toEqual([
        { state: { ipHash }, ipHash },
        { state: { ipHash }, ipHash },
      ]);
    });

    const stub = await planAgent(id);
    const scan = await runInDurableObject(stub, async (agent: PlanAgent, ctx) => {
      // The first activity schedules the idle check in the background, which sets the alarm.
      await agent.whenIdle();
      const sql = ctx.storage.sql;
      const tables = sql
        .exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
        .toArray()
        .map((row) => row.name);
      const read: string[] = [];
      const skipped: string[] = [];
      const found: string[] = [];
      for (const table of tables) {
        // _cf_ tables are Cloudflare's own and can't be read with SQL. _cf_KV is read through storage.list() below.
        // _cf_METADATA holds the alarm time, set by the idle check's schedule (Requirement 14.5).
        if (table.startsWith("_cf_")) {
          skipped.push(table);
          continue;
        }
        read.push(table);
        for (const row of sql.exec(`SELECT * FROM "${table.replaceAll('"', '""')}"`).toArray()) {
          for (const [column, value] of Object.entries(row)) {
            if (holdsIp(value, ip)) found.push(`${table}.${column}`);
            if (typeof value === "string" && value.includes(ipHash)) found.push(`${table}.${column} (hash)`);
          }
        }
      }
      const kv = await ctx.storage.list();
      for (const [key, value] of kv) {
        if (holdsIp([key, value], ip)) found.push(`kv:${key}`);
        if (JSON.stringify(leaves([key, value]).filter((l) => typeof l === "string")).includes(ipHash)) {
          found.push(`kv:${key} (hash)`);
        }
      }
      return { read, skipped, found, kvKeys: kv.size };
    });

    // Every table was read: the App's ctb_ tables and the SDK's cf_agents_ tables, with the plan in them.
    expect(scan.read).toEqual(expect.arrayContaining([...STORE_TABLES, "cf_agents_state"]));
    expect(scan.read.some((t) => t.startsWith("cf_agents_"))).toBe(true);
    expect(scan.skipped).toEqual(["_cf_KV", "_cf_METADATA"]);
    expect(scan.kvKeys).toBeGreaterThan(0);
    expect(scan.found).toEqual([]);

    // The session wrote log lines, and none of them holds the IP.
    expect(lines.some((line) => line.includes('"plan_loaded"'))).toBe(true);
    expect(lines.filter((line) => holdsIp(line, ip))).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Select build
// ---------------------------------------------------------------------------------------------------------------

describe("Select build", () => {
  it("shows RNO-1044 with PO-4480's 3 dates and Kestrand's record, refuses an unknown id, clears on null", async () => {
    const stub = await planAgent(crypto.randomUUID());
    expect(await stub.loadSample({})).toEqual({ ok: true });
    expect(await stub.selectBuild({ buildId: "RNO-1044" })).toEqual({ ok: true });

    const state = await readState(stub);
    const d0 = state.plan?.d0;
    if (d0 === null || d0 === undefined) throw new Error("The loaded plan has no load day");
    const d = (n: number): string => addDays(d0, n);
    const detail = state.selected;
    expect(detail).toMatchObject({ buildId: "RNO-1044", status: "AtRisk", needDate: d(31), optionsNote: OPTIONS_NOTE });
    expect(state.options).toBeNull();

    const po4480 = detail?.parts.find((p) => p.partId === "PDU-3P")?.lots.find((l) => l.lotId === "PO-4480");
    expect(po4480).toMatchObject({ date: d(27), likelyDate: d(36) });
    expect(po4480?.dateHistory).toMatchObject({
      count: 3,
      countLabel: "3 dates on this order",
      entries: [
        { date: d(13), changedOn: null },
        { date: d(20), changedOn: d(-12) },
        { date: d(27), changedOn: d(-3) },
      ],
    });
    expect(detail?.likelyBasis).toMatchObject({
      partId: "PDU-3P",
      supplier: {
        name: "Kestrand Power",
        daysLate: [0, 0, 6, 9, 9, 10, 12, 16],
        median: 9,
        onTime: 2,
        likelyDelay: 9,
        likelyApplies: true,
      },
      lot: { lotId: "PO-4480", date: d(27), likelyDate: d(36) },
    });

    // An unknown build is refused and the selection stays.
    expect(await stub.selectBuild({ buildId: "RNO-9999" })).toMatchObject({ ok: false, code: "UNKNOWN_BUILD" });
    expect((await readState(stub)).selected?.buildId).toBe("RNO-1044");

    // Null clears it.
    expect(await stub.selectBuild({ buildId: null })).toEqual({ ok: true });
    const cleared = await readState(stub);
    expect(cleared.selected).toBeNull();
    expect(cleared.board).toHaveLength(8);
  });
});
