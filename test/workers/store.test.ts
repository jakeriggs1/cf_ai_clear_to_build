import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

import {
  activeReview,
  addCallRecord,
  addChatMessage,
  addLotEvents,
  CALLS_KEEP,
  CHAT_KEEP,
  clearPlanData,
  createTables,
  discardPending,
  distinctDatesForPo,
  getCard,
  getMeta,
  getReview,
  getUsageRow,
  inTransaction,
  insertCard,
  insertDecision,
  insertReview,
  KEPT_ON_RESET,
  latestPublished,
  listCallRecords,
  listCards,
  listChat,
  listDecisions,
  listLotEvents,
  listReviews,
  loadPlan,
  pendingCard,
  putUsageRow,
  savePlan,
  setMeta,
  STORE_TABLES,
  updateCard,
  updateChatMessage,
  updateReview,
} from "../../src/agent/store";
import type { CallRecord, CardRecord } from "../../src/agent/store";
import { applyChanges, applyOption } from "../../src/engine/apply";
import { reviewAsks } from "../../src/engine/asks";
import { calculate } from "../../src/engine/calculate";
import type { ResolvedChange } from "../../src/engine/changes";
import { addDays } from "../../src/engine/dates";
import { diff } from "../../src/engine/diff";
import type { Plan } from "../../src/engine/types";
import { validateChanges } from "../../src/engine/validate";
import { buildSample } from "../../src/sample/sample";

const D0 = "2026-12-09";
const d = (n: number): string => addDays(D0, n);
const sample = buildSample(D0);
// Epoch milliseconds for 2026-12-09T12:00:00Z, the base of the timestamps below.
const NOON = Date.UTC(2026, 11, 9, 12);

// Runs `fn` against the SQLite storage of a fresh Plan_Agent, with the tables created. Each call gets its own
// Visitor_Id, so no test sees another's rows. The assertions run inside the Durable Object.
function withStore(fn: (sql: SqlStorage, storage: DurableObjectStorage) => void): Promise<void> {
  const stub = env.PlanAgent.getByName(crypto.randomUUID());
  return runInDurableObject(stub, (_instance, state) => {
    createTables(state.storage.sql);
    fn(state.storage.sql, state.storage);
  });
}

function countRows(sql: SqlStorage, table: string): number {
  return sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`).one().n;
}

function rowCount(plan: Plan): number {
  const bomLines = plan.rackTypes.reduce((total, r) => total + r.bom.length, 0);
  return (
    plan.partners.length +
    plan.lanes.length +
    plan.suppliers.length +
    plan.parts.length +
    plan.rackTypes.length +
    bomLines +
    plan.builds.length +
    plan.stock.length +
    plan.lots.length +
    plan.receipts.length +
    plan.firstInLine.length
  );
}

// The sample after a split (PO-4471), a full receipt (PO-4462), a date change (PO-4472), a Reno transfer of 56
// OPT-SR8 to Venlo and a first-in-line decision, so the plan has split rows, a closed lot, a transfer lot, an added
// receipt and a first-in-line rank.
function changedSample(): { plan: Plan; history: ReturnType<typeof applyChanges>["history"] } {
  const validation = validateChanges(sample.plan, D0, [
    {
      type: "lot_split",
      lot: { po: "PO-4471" },
      splits: [
        { qty: 72, date: d(16) },
        { qty: 48, date: d(30) },
      ],
    },
    { type: "lot_received", lot: { po: "PO-4462" }, qty: 32, date: D0 },
    { type: "lot_date", lot: { po: "PO-4472" }, new_date: d(22) },
  ]);
  if (!validation.ok) throw new Error(`The changes failed their checks: ${JSON.stringify(validation.checks)}`);
  const applied = applyChanges(sample.plan, validation.resolved as ResolvedChange[], D0);
  const shipped = applyOption(applied.plan, {
    type: "transfer",
    partId: "OPT-SR8",
    fromPartnerId: "RNO",
    toPartnerId: "VNL",
    qty: 56,
    arrivalDate: d(8),
  });
  const plan = applyOption(shipped, {
    type: "first_in_line",
    partnerId: "VNL",
    partId: "OPT-SR8",
    order: ["VNL-2072"],
  });
  return { plan, history: applied.history };
}

function card(id: string, createdAt: number, status: CardRecord["status"] = "pending"): CardRecord {
  return {
    id,
    createdAt,
    sourceText: `Update ${id}`,
    changes: [{ type: "lot_date", lot: { po: "PO-4480" }, new_date: d(34) }],
    checks: [],
    status,
  };
}

function call(n: number): CallRecord {
  return {
    day: D0,
    kind: "route",
    promptTokens: 1000 + n,
    completionTokens: 100 + n,
    neurons: 50 + n,
    ms: 800 + n,
    estimated: n % 2 === 0,
  };
}

describe("createTables", () => {
  it("creates every table with the ctb_ prefix, and running it again changes nothing", async () => {
    await withStore((sql) => {
      createTables(sql);
      createTables(sql);
      const names = sql
        .exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'")
        .toArray()
        .map((row) => row.name)
        .filter((name) => name.startsWith("ctb_"));
      expect(names.sort()).toEqual([...STORE_TABLES].sort());
      expect(STORE_TABLES.every((name) => name.startsWith("ctb_"))).toBe(true);
      for (const table of STORE_TABLES) expect(countRows(sql, table), table).toBe(0);
    });
  });
});

describe("plan meta", () => {
  it("is empty at first, and setMeta changes only the fields it is given", async () => {
    await withStore((sql) => {
      expect(getMeta(sql)).toEqual({
        hasPlan: false,
        d0: null,
        loadedAt: null,
        lastActivityAt: null,
        scheduleId: null,
        idleScheduleId: null,
      });
      setMeta(sql, { d0: D0, loadedAt: NOON, lastActivityAt: NOON + 5 });
      setMeta(sql, { scheduleId: "weekly-1", lastActivityAt: NOON + 9 });
      expect(getMeta(sql)).toEqual({
        hasPlan: false,
        d0: D0,
        loadedAt: NOON,
        lastActivityAt: NOON + 9,
        scheduleId: "weekly-1",
        idleScheduleId: null,
      });
      setMeta(sql, { scheduleId: null });
      expect(getMeta(sql).scheduleId).toBeNull();
      expect(countRows(sql, "ctb_plan_meta")).toBe(1);
    });
  });
});

describe("loadPlan and savePlan", () => {
  it("loads nothing before a plan is saved", async () => {
    await withStore((sql) => {
      expect(loadPlan(sql)).toBeNull();
    });
  });

  it("round-trips the sample plan exactly", async () => {
    await withStore((sql) => {
      expect(savePlan(sql, sample.plan)).toBe(rowCount(sample.plan));
      expect(getMeta(sql).hasPlan).toBe(true);
      expect(loadPlan(sql)).toStrictEqual(sample.plan);
    });
  });

  it("round-trips a plan with split rows, a closed lot, a transfer lot, a new receipt and a first-in-line rank", async () => {
    const { plan } = changedSample();
    expect(plan.lots.map((l) => l.id)).toEqual(expect.arrayContaining(["PO-4471.1", "PO-4471.2", "TR-1"]));
    expect(plan.lots.find((l) => l.id === "TR-1")).toMatchObject({ kind: "transfer", supplierId: null });
    expect(plan.lots.find((l) => l.id === "PO-4462")).toMatchObject({ status: "closed", qtyOpen: 0 });
    expect(plan.receipts).toHaveLength(sample.plan.receipts.length + 1);
    expect(plan.firstInLine).toHaveLength(1);

    await withStore((sql) => {
      savePlan(sql, plan);
      expect(loadPlan(sql)).toStrictEqual(plan);
    });
  });

  it("writes only the rows that changed, and replaces the whole plan", async () => {
    const { plan } = changedSample();
    await withStore((sql) => {
      savePlan(sql, sample.plan);
      // The same plan again writes nothing.
      expect(savePlan(sql, sample.plan)).toBe(0);

      // The changed plan rewrites a few lot, stock, receipt and first-in-line rows, not the whole plan.
      const written = savePlan(sql, plan);
      expect(written).toBeGreaterThan(0);
      expect(written).toBeLessThan(20);
      expect(loadPlan(sql)).toStrictEqual(plan);

      // Back to the sample: the extra lot, receipt and first-in-line rows are deleted.
      savePlan(sql, sample.plan);
      expect(loadPlan(sql)).toStrictEqual(sample.plan);
      expect(countRows(sql, "ctb_first_in_line")).toBe(0);
      expect(countRows(sql, "ctb_lots")).toBe(sample.plan.lots.length);

      // A smaller plan, down to an empty one, also round-trips.
      const empty: Plan = {
        partners: [],
        lanes: [],
        suppliers: [],
        parts: [],
        rackTypes: [],
        builds: [],
        stock: [],
        lots: [],
        receipts: [],
        firstInLine: [],
      };
      expect(savePlan(sql, empty)).toBe(rowCount(sample.plan));
      expect(loadPlan(sql)).toStrictEqual(empty);
    });
  });
});

describe("lot date history", () => {
  it("stores events in date order and counts the dates on a PO", async () => {
    const { history } = changedSample();
    await withStore((sql) => {
      addLotEvents(sql, sample.history);
      addLotEvents(sql, history, "card-1");

      expect(distinctDatesForPo(sql, "PO-4480")).toBe(3);
      // PO-4471 was promised for D+6 and split into D+16 and D+30.
      expect(distinctDatesForPo(sql, "PO-4471")).toBe(3);
      expect(distinctDatesForPo(sql, "PO-4472")).toBe(2);
      expect(distinctDatesForPo(sql, "PO-9999")).toBe(0);

      const all = listLotEvents(sql);
      expect(all).toEqual([
        ...sample.history.map((e) => ({ ...e, changeId: null })),
        ...history.map((e) => ({ ...e, changeId: "card-1" })),
      ]);

      // Since the D-7 review: PO-4480's move on D-3 and the changes applied on D0.
      const since = listLotEvents(sql, d(-7));
      expect(since.map((e) => [e.lotId, e.changedAt])).toEqual([
        ["PO-4480", d(-3)],
        ...history.map((e) => [e.lotId, D0]),
      ]);
      // A change on the baseline day itself was already in that review.
      expect(listLotEvents(sql, D0)).toEqual([]);
    });
  });
});

describe("change cards", () => {
  it("stores a pending card, updates it and discards it", async () => {
    await withStore((sql) => {
      expect(pendingCard(sql)).toBeNull();
      insertCard(sql, card("c1", NOON));
      expect(getCard(sql, "c1")).toEqual(card("c1", NOON));
      expect(pendingCard(sql)?.id).toBe("c1");

      const checks = [{ index: 0, code: "UNKNOWN_ID" as const, field: "lot.po", message: "There is no PO-1." }];
      const changes = [{ type: "lot_date" as const, lot: { po: "PO-1" }, new_date: d(3) }];
      expect(updateCard(sql, "c1", { changes, checks })).toBe(true);
      expect(getCard(sql, "c1")).toMatchObject({ changes, checks, status: "pending" });
      expect(updateCard(sql, "missing", { status: "applied" })).toBe(false);

      insertCard(sql, card("c2", NOON + 10));
      expect(pendingCard(sql)?.id).toBe("c2");
      expect(discardPending(sql)).toBe(2);
      expect(pendingCard(sql)).toBeNull();
      expect(getCard(sql, "c1")?.status).toBe("discarded");
      expect(discardPending(sql)).toBe(0);

      insertCard(sql, card("c3", NOON + 20));
      expect(updateCard(sql, "c3", { status: "applied" })).toBe(true);
      expect(pendingCard(sql)).toBeNull();
      expect(getCard(sql, "missing")).toBeNull();
    });
  });

  it("lists cards oldest first, by time, status and limit", async () => {
    await withStore((sql) => {
      insertCard(sql, card("c2", NOON + 20, "applied"));
      insertCard(sql, card("c1", NOON + 10, "discarded"));
      insertCard(sql, card("c3", NOON + 30, "applied"));
      insertCard(sql, card("c4", NOON + 40));

      const ids = (cards: CardRecord[]) => cards.map((c) => c.id);
      expect(ids(listCards(sql))).toEqual(["c1", "c2", "c3", "c4"]);
      expect(ids(listCards(sql, { since: NOON + 20 }))).toEqual(["c3", "c4"]);
      expect(ids(listCards(sql, { status: "applied" }))).toEqual(["c2", "c3"]);
      expect(ids(listCards(sql, { limit: 2 }))).toEqual(["c3", "c4"]);
      expect(ids(listCards(sql, { since: NOON, status: "applied", limit: 1 }))).toEqual(["c3"]);
      expect(() => listCards(sql, { limit: -1 })).toThrow(/Invalid limit/);
    });
  });
});

describe("decisions", () => {
  it("stores decisions with their details and lists them since a time", async () => {
    await withStore((sql) => {
      const details = { action: { type: "transfer", partId: "OPT-SR8", qty: 56 }, lotId: "TR-1" };
      insertDecision(sql, { id: "dec-1", createdAt: NOON, buildId: "VNL-2072", optionType: "transfer", details });
      insertDecision(sql, {
        id: "dec-2",
        createdAt: NOON + 100,
        buildId: "VNL-2071",
        optionType: "first_in_line",
        details: { order: ["VNL-2071"] },
      });
      expect(listDecisions(sql)).toEqual([
        { id: "dec-1", createdAt: NOON, buildId: "VNL-2072", optionType: "transfer", details },
        {
          id: "dec-2",
          createdAt: NOON + 100,
          buildId: "VNL-2071",
          optionType: "first_in_line",
          details: { order: ["VNL-2071"] },
        },
      ]);
      expect(listDecisions(sql, { since: NOON }).map((x) => x.id)).toEqual(["dec-2"]);
    });
  });
});

describe("reviews", () => {
  it("finds the active review and the newest published baseline", async () => {
    const baselineResult = calculate(sample.baseline.plan, sample.baseline.asOf);
    const loaded = calculate(sample.plan, D0);
    const changes = diff(baselineResult, loaded);
    const asks = reviewAsks({
      plan: sample.plan,
      result: loaded,
      baselineDate: sample.baseline.publishedAt,
      history: sample.history,
      transfers: [],
    });
    const seededAt = Date.UTC(2026, 11, 2);

    await withStore((sql) => {
      expect(activeReview(sql)).toBeNull();
      expect(latestPublished(sql)).toBeNull();

      // The sample's D-7 review, published, with its result as the baseline.
      insertReview(sql, {
        id: "r0",
        status: "published",
        createdAt: seededAt,
        publishedAt: seededAt,
        finalText: sample.baseline.summary,
        result: baselineResult,
      });
      expect(getReview(sql, "r0")).toEqual({
        id: "r0",
        instanceId: null,
        status: "published",
        createdAt: seededAt,
        publishedAt: seededAt,
        draftText: null,
        finalText: sample.baseline.summary,
        usedTemplate: false,
        result: baselineResult,
        diff: null,
        asks: null,
      });

      insertReview(sql, { id: "r1", status: "running", createdAt: NOON, instanceId: "wf-1" });
      expect(activeReview(sql)?.id).toBe("r1");
      const waiting = { status: "waiting", draftText: "Draft", usedTemplate: true, diff: changes, asks } as const;
      expect(updateReview(sql, "r1", waiting)).toBe(true);
      expect(activeReview(sql)).toMatchObject({ id: "r1", ...waiting });
      expect(latestPublished(sql)?.id).toBe("r0");

      const published = { status: "published", publishedAt: NOON + 60_000, finalText: "Final", result: loaded } as const;
      expect(updateReview(sql, "r1", published)).toBe(true);
      expect(activeReview(sql)).toBeNull();
      expect(latestPublished(sql)).toMatchObject({ id: "r1", finalText: "Final", result: loaded, draftText: "Draft" });

      // A rejected review never becomes the baseline.
      insertReview(sql, { id: "r2", status: "rejected", createdAt: NOON + 120_000 });
      expect(latestPublished(sql)?.id).toBe("r1");
      expect(updateReview(sql, "missing", { status: "failed" })).toBe(false);

      expect(listReviews(sql, 10).map((r) => r.id)).toEqual(["r0", "r1", "r2"]);
      expect(listReviews(sql, 2).map((r) => r.id)).toEqual(["r1", "r2"]);
    });
  });
});

describe("chat", () => {
  it("keeps the newest 200 messages and lists them oldest first", async () => {
    await withStore((sql) => {
      for (let i = 1; i <= CHAT_KEEP + 5; i++) {
        addChatMessage(sql, {
          id: `m${i}`,
          createdAt: NOON + i,
          role: i % 2 === 1 ? "user" : "assistant",
          text: `Message ${i}`,
          kind: i % 2 === 1 ? "question" : "answer",
        });
      }
      expect(countRows(sql, "ctb_chat_messages")).toBe(CHAT_KEEP);
      const all = listChat(sql, 1000);
      expect(all).toHaveLength(CHAT_KEEP);
      expect(all[0]).toEqual({
        id: "m6",
        createdAt: NOON + 6,
        role: "assistant",
        text: "Message 6",
        kind: "answer",
        meta: {},
      });
      expect(all[CHAT_KEEP - 1].id).toBe(`m${CHAT_KEEP + 5}`);
      expect(listChat(sql, 3).map((m) => m.id)).toEqual(["m203", "m204", "m205"]);
    });
  });

  it("updates a message's text, kind and meta, and breaks ties in time by insertion order", async () => {
    await withStore((sql) => {
      addChatMessage(sql, { id: "a", createdAt: NOON, role: "assistant", text: "", kind: "explanation" });
      addChatMessage(sql, { id: "b", createdAt: NOON, role: "user", text: "Next", kind: "question" });
      expect(updateChatMessage(sql, "a", { text: "Template text", meta: { replaced: true } })).toBe(true);
      expect(updateChatMessage(sql, "b", { meta: { unverifiedNumbers: ["17"] } })).toBe(true);
      expect(updateChatMessage(sql, "missing", { text: "x" })).toBe(false);
      expect(listChat(sql, 10)).toEqual([
        {
          id: "a",
          createdAt: NOON,
          role: "assistant",
          text: "Template text",
          kind: "explanation",
          meta: { replaced: true },
        },
        { id: "b", createdAt: NOON, role: "user", text: "Next", kind: "question", meta: { unverifiedNumbers: ["17"] } },
      ]);
    });
  });
});

describe("AI usage", () => {
  it("stores the visitor's ledger for a day and replaces it", async () => {
    await withStore((sql) => {
      expect(getUsageRow(sql, D0)).toBeNull();
      putUsageRow(sql, { ledger: { day: D0, committed: 77, reserved: { "call-2": 300 } }, calls: 1 });
      putUsageRow(sql, { ledger: { day: D0, committed: 129, reserved: {} }, calls: 2 });
      putUsageRow(sql, { ledger: { day: d(1), committed: 5, reserved: { x: 1 } }, calls: 1 });
      expect(getUsageRow(sql, D0)).toEqual({ ledger: { day: D0, committed: 129, reserved: {} }, calls: 2 });
      expect(getUsageRow(sql, d(1))).toEqual({ ledger: { day: d(1), committed: 5, reserved: { x: 1 } }, calls: 1 });
    });
  });

  it("keeps the newest 50 call records, with numbers only", async () => {
    await withStore((sql) => {
      for (let n = 1; n <= CALLS_KEEP + 5; n++) addCallRecord(sql, call(n));
      expect(countRows(sql, "ctb_ai_calls")).toBe(CALLS_KEEP);
      const records = listCallRecords(sql, 100);
      expect(records).toHaveLength(CALLS_KEEP);
      expect(records[0]).toEqual(call(6));
      expect(records[CALLS_KEEP - 1]).toEqual(call(CALLS_KEEP + 5));
      expect(listCallRecords(sql, 2)).toEqual([call(CALLS_KEEP + 4), call(CALLS_KEEP + 5)]);
    });
  });
});

describe("clearPlanData", () => {
  it("empties every table except the AI usage and call records, and keeps the activity time", async () => {
    const { plan, history } = changedSample();
    await withStore((sql) => {
      setMeta(sql, {
        d0: D0,
        loadedAt: NOON,
        lastActivityAt: NOON + 1,
        scheduleId: "weekly-1",
        idleScheduleId: "idle-1",
      });
      savePlan(sql, plan);
      addLotEvents(sql, [...sample.history, ...history]);
      insertCard(sql, card("c1", NOON));
      insertDecision(sql, { id: "dec-1", createdAt: NOON, buildId: "VNL-2072", optionType: "transfer", details: {} });
      insertReview(sql, { id: "r1", status: "waiting", createdAt: NOON });
      addChatMessage(sql, { id: "m1", createdAt: NOON, role: "user", text: "Hello", kind: "question" });
      putUsageRow(sql, { ledger: { day: D0, committed: 77, reserved: {} }, calls: 1 });
      addCallRecord(sql, call(1));
      for (const table of STORE_TABLES) expect(countRows(sql, table), table).toBeGreaterThan(0);

      clearPlanData(sql);

      for (const table of STORE_TABLES) {
        const expected = KEPT_ON_RESET.includes(table) || table === "ctb_plan_meta" ? 1 : 0;
        expect(countRows(sql, table), table).toBe(expected);
      }
      expect(loadPlan(sql)).toBeNull();
      expect(getMeta(sql)).toEqual({
        hasPlan: false,
        d0: null,
        loadedAt: null,
        lastActivityAt: NOON + 1,
        scheduleId: null,
        idleScheduleId: "idle-1",
      });
      expect(getUsageRow(sql, D0)?.ledger.committed).toBe(77);
      expect(listCallRecords(sql, 10)).toEqual([call(1)]);

      // A plan can be loaded again after a reset.
      savePlan(sql, sample.plan);
      expect(loadPlan(sql)).toStrictEqual(sample.plan);
    });
  });
});

describe("inTransaction", () => {
  it("commits every write together and returns the function's value", async () => {
    const { plan, history } = changedSample();
    await withStore((sql, storage) => {
      savePlan(sql, sample.plan);
      insertCard(sql, card("c1", NOON));
      const written = inTransaction(storage, () => {
        const n = savePlan(sql, plan);
        addLotEvents(sql, history, "c1");
        updateCard(sql, "c1", { status: "applied" });
        return n;
      });
      expect(written).toBeGreaterThan(0);
      expect(loadPlan(sql)).toStrictEqual(plan);
      expect(listLotEvents(sql)).toHaveLength(history.length);
      expect(getCard(sql, "c1")?.status).toBe("applied");
    });
  });

  it("rolls back every write when the function throws", async () => {
    const { plan, history } = changedSample();
    await withStore((sql, storage) => {
      savePlan(sql, sample.plan);
      insertCard(sql, card("c1", NOON));
      expect(() =>
        inTransaction(storage, () => {
          savePlan(sql, plan);
          addLotEvents(sql, history, "c1");
          updateCard(sql, "c1", { status: "applied" });
          throw new Error("This change no longer matches the plan");
        }),
      ).toThrow(/no longer matches/);
      expect(loadPlan(sql)).toStrictEqual(sample.plan);
      expect(listLotEvents(sql)).toEqual([]);
      expect(getCard(sql, "c1")?.status).toBe("pending");
    });
  });

  it("refuses a function that returns a promise, and rolls back its writes", async () => {
    await withStore((sql, storage) => {
      expect(() =>
        inTransaction(storage, async () => {
          insertCard(sql, card("c1", NOON));
        }),
      ).toThrow(/synchronous/);
      expect(getCard(sql, "c1")).toBeNull();
    });
  });
});
