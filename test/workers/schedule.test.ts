import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { getAgentByName } from "agents";
import type { Schedule } from "agents";
import { describe, expect, it } from "vitest";

import { IDLE_DAYS, SCHEDULE_DAYS } from "../../src/agent/plan-agent";
import type { PlanAgent } from "../../src/agent/plan-agent";
import { addCallRecord, addChatMessage, getMeta, putUsageRow, setMeta, STORE_TABLES } from "../../src/agent/store";
import type { Meta } from "../../src/agent/store";
import { initialClientState } from "../../src/agent/view";
import { todayUtc } from "../../src/shared/clock";
import type { CallableArgs, ClientState, ScheduleView } from "../../src/shared/protocol";
import { formatDateShort } from "../../src/text/format";

// Integration tests for the weekly review schedule, visitor activity and the idle cleanup (Requirement 14).
//
// How the tests reach the agent:
// - Each test has its own Visitor_Id, and every call goes over Durable Object RPC (`getAgentByName`). None goes
//   through the Worker, so no test needs a client IP.
// - The real scheduler callbacks are 7 and 30 days out, so the tests set `last_activity_at` through the store and
//   call `scheduledReview` and `idleCheck` directly with `runInDurableObject`, as the scheduler would.
// - The idle cleanup ends the instance with `destroy()`. The tests then read a new instance under the same name and
//   check that it starts with nothing stored.

const DAY_MS = 86_400_000;
const IDLE_MS = IDLE_DAYS * DAY_MS;

const SCHEDULE_OFF: ScheduleView = { on: false, nextRun: null, nextRunLabel: null };

type PlanStub = DurableObjectStub<PlanAgent>;

/** What a test reads back from the agent, once its background work is done. */
interface Snapshot {
  readonly list: Schedule<unknown>[];
  readonly meta: Meta;
  readonly state: ClientState;
  /** The Durable Object's alarm time, or null when none is set. */
  readonly alarm: number | null;
  /** The number of rows in each of the store's tables. */
  readonly rows: Record<string, number>;
}

/** A new visitor's agent, started, with nothing done yet. */
function newVisitor(name: string = crypto.randomUUID()): Promise<PlanStub> {
  return getAgentByName(env.PlanAgent, name);
}

function snapshot(stub: PlanStub): Promise<Snapshot> {
  return runInDurableObject(stub, async (agent: PlanAgent, ctx) => {
    await agent.whenIdle();
    const sql = ctx.storage.sql;
    const rows: Record<string, number> = {};
    for (const table of STORE_TABLES) {
      rows[table] = sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`).one().n;
    }
    const value = {
      list: await agent.listSchedules(),
      meta: getMeta(sql),
      state: agent.state,
      alarm: await ctx.storage.getAlarm(),
      rows,
    };
    return JSON.parse(JSON.stringify(value)) as Snapshot;
  });
}

function byCallback(list: readonly Schedule<unknown>[], callback: string): Schedule<unknown>[] {
  return list.filter((s) => s.callback === callback);
}

/** The one schedule for `callback`. Fails the test when there is none or more than one. */
function onlySchedule(list: readonly Schedule<unknown>[], callback: string): Schedule<unknown> {
  const found = byCallback(list, callback);
  expect(found).toHaveLength(1);
  return found[0];
}

/** When the idle check for activity at `lastActivityAt` is due, in the SDK's whole seconds. */
function idleDueSeconds(lastActivityAt: number): number {
  return Math.ceil((lastActivityAt + IDLE_MS) / 1000);
}

/** Sets `last_activity_at` through the store and returns the time set. */
function setLastActivity(stub: PlanStub, daysAgo: number): Promise<number> {
  return runInDurableObject(stub, async (agent: PlanAgent, ctx) => {
    await agent.whenIdle();
    const at = Date.now() - daysAgo * DAY_MS;
    setMeta(ctx.storage.sql, { lastActivityAt: at });
    return at;
  });
}

/** Instances that idleCheck destroyed. A read after the cleanup must reach a new instance, never one of these. */
const destroyedAgents = new WeakSet<PlanAgent>();

/**
 * The agent under `name` once the destroyed instance has ended. `destroy()` ends the instance just after it returns,
 * so the first reads can still reach the old one; this waits for a new one.
 */
async function freshInstance(name: string): Promise<PlanStub> {
  for (let attempt = 0; attempt < 100; attempt++) {
    try {
      const stub = await newVisitor(name);
      const isNew = await runInDurableObject(stub, (agent: PlanAgent) => !destroyedAgents.has(agent));
      if (isNew) return stub;
    } catch {
      // The old instance is ending. The next attempt gets a new one.
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("No new instance started after the idle cleanup");
}

describe("Weekly schedule (Requirements 14.1 and 14.2)", () => {
  it("is off by default: a fresh plan has only the idle check scheduled", async () => {
    const stub = await newVisitor();
    const untouched = await snapshot(stub);
    expect(untouched.state.schedule).toEqual(SCHEDULE_OFF);
    expect(untouched.list).toEqual([]);

    expect(await stub.loadSample({})).toEqual({ ok: true });
    const loaded = await snapshot(stub);
    expect(loaded.state.plan).not.toBeNull();
    expect(loaded.state.schedule).toEqual(SCHEDULE_OFF);
    expect(loaded.meta.scheduleId).toBeNull();
    expect(loaded.list.map((s) => s.callback)).toEqual(["idleCheck"]);
  });

  it("turning it on creates one 7-day interval for scheduledReview and shows the next run", async () => {
    const stub = await newVisitor();
    expect(await stub.loadSample({})).toEqual({ ok: true });

    const before = Date.now();
    expect(await stub.setSchedule({ on: true })).toEqual({ ok: true });
    const after = Date.now();
    const { list, meta, state } = await snapshot(stub);

    const weekly = onlySchedule(list, "scheduledReview");
    // 7 days of 86,400 s.
    expect(weekly).toMatchObject({ type: "interval", intervalSeconds: 604_800, id: meta.scheduleId });
    // The first run is one interval from now, stored in whole seconds.
    expect(weekly.time).toBeGreaterThanOrEqual(Math.floor((before + SCHEDULE_DAYS * DAY_MS) / 1000));
    expect(weekly.time).toBeLessThanOrEqual(Math.ceil((after + SCHEDULE_DAYS * DAY_MS) / 1000));
    expect(list).toHaveLength(2);

    const nextRun = todayUtc(weekly.time * 1000);
    expect([todayUtc(before + SCHEDULE_DAYS * DAY_MS), todayUtc(after + SCHEDULE_DAYS * DAY_MS)]).toContain(nextRun);
    expect(state.schedule).toEqual({ on: true, nextRun, nextRunLabel: formatDateShort(nextRun) });
  });

  it("turning it on again keeps the one schedule and its next run", async () => {
    const stub = await newVisitor();
    expect(await stub.loadSample({})).toEqual({ ok: true });
    expect(await stub.setSchedule({ on: true })).toEqual({ ok: true });
    const first = await snapshot(stub);

    expect(await stub.setSchedule({ on: true })).toEqual({ ok: true });
    expect(await stub.setSchedule({ on: true })).toEqual({ ok: true });
    const again = await snapshot(stub);

    const weekly = onlySchedule(again.list, "scheduledReview");
    const firstWeekly = onlySchedule(first.list, "scheduledReview");
    expect(weekly.id).toBe(firstWeekly.id);
    expect(weekly.time).toBe(firstWeekly.time);
    expect(again.meta.scheduleId).toBe(firstWeekly.id);
    expect(again.state.schedule).toEqual(first.state.schedule);
  });

  it("turning it off removes the schedule and its id, and keeps the idle check", async () => {
    const stub = await newVisitor();
    expect(await stub.loadSample({})).toEqual({ ok: true });
    expect(await stub.setSchedule({ on: true })).toEqual({ ok: true });
    const on = await snapshot(stub);

    expect(await stub.setSchedule({ on: false })).toEqual({ ok: true });
    const off = await snapshot(stub);
    expect(byCallback(off.list, "scheduledReview")).toHaveLength(0);
    expect(off.meta.scheduleId).toBeNull();
    expect(off.state.schedule).toEqual(SCHEDULE_OFF);
    expect(onlySchedule(off.list, "idleCheck").id).toBe(on.meta.idleScheduleId);

    // Off while already off changes nothing.
    expect(await stub.setSchedule({ on: false })).toEqual({ ok: true });
    const stillOff = await snapshot(stub);
    expect(stillOff.list).toEqual(off.list);
    expect(stillOff.state.schedule).toEqual(SCHEDULE_OFF);
  });

  it("refuses with NO_PLAN when there is no plan, before and after a reset", async () => {
    const stub = await newVisitor();
    expect(await stub.setSchedule({ on: true })).toMatchObject({ ok: false, code: "NO_PLAN" });
    expect(await stub.setSchedule({ on: false })).toMatchObject({ ok: false, code: "NO_PLAN" });

    expect(await stub.loadSample({})).toEqual({ ok: true });
    expect(await stub.reset()).toEqual({ ok: true });
    expect(await stub.setSchedule({ on: true })).toMatchObject({ ok: false, code: "NO_PLAN" });

    const { list, meta, state } = await snapshot(stub);
    expect(byCallback(list, "scheduledReview")).toHaveLength(0);
    expect(meta.scheduleId).toBeNull();
    expect(state.schedule).toEqual(SCHEDULE_OFF);
  });

  it("refuses bad arguments with BAD_INPUT and schedules nothing", async () => {
    const stub = await newVisitor();
    expect(await stub.loadSample({})).toEqual({ ok: true });

    const bad: unknown[] = [undefined, null, {}, { on: "true" }, { on: 1 }, { on: true, every: 7 }, [true]];
    for (const args of bad) {
      const ack = await stub.setSchedule(args as CallableArgs["setSchedule"]);
      expect(ack, JSON.stringify(args) ?? "undefined").toMatchObject({ ok: false, code: "BAD_INPUT" });
    }

    const { list, meta, state } = await snapshot(stub);
    expect(byCallback(list, "scheduledReview")).toHaveLength(0);
    expect(meta.scheduleId).toBeNull();
    expect(state.schedule).toEqual(SCHEDULE_OFF);
  });

  it("Reset cancels the weekly schedule and keeps the idle check", async () => {
    const stub = await newVisitor();
    expect(await stub.loadSample({})).toEqual({ ok: true });
    expect(await stub.setSchedule({ on: true })).toEqual({ ok: true });
    const before = await snapshot(stub);
    expect(before.meta.idleScheduleId).not.toBeNull();

    expect(await stub.reset()).toEqual({ ok: true });
    const after = await snapshot(stub);
    expect(byCallback(after.list, "scheduledReview")).toHaveLength(0);
    expect(after.meta.scheduleId).toBeNull();
    expect(after.state.schedule).toEqual(SCHEDULE_OFF);

    const idle = onlySchedule(after.list, "idleCheck");
    expect(after.meta.idleScheduleId).toBe(before.meta.idleScheduleId);
    expect(idle.id).toBe(before.meta.idleScheduleId);
    expect(after.alarm).not.toBeNull();
  });
});

describe("Visitor activity (Requirement 14.4)", () => {
  // Each callable with arguments that pass its argument check. Several are then refused (no such card, build or
  // text), which still counts as activity. None makes a model call.
  const calls: readonly (readonly [string, (stub: PlanStub) => Promise<unknown>])[] = [
    ["loadSample", (s) => s.loadSample({ replace: true })],
    ["reset", (s) => s.reset()],
    ["selectBuild", (s) => s.selectBuild({ buildId: null })],
    ["getChat", (s) => s.getChat()],
    ["getUsage", (s) => s.getUsage()],
    ["sendMessage", (s) => s.sendMessage({ text: " " })],
    [
      "editCard",
      (s) =>
        s.editCard({
          cardId: "no-such-card",
          changes: [{ type: "lot_date", lot: { po: "PO-4480" }, new_date: "2030-01-01" }],
        }),
    ],
    ["applyCard", (s) => s.applyCard({ cardId: "no-such-card" })],
    ["discardCard", (s) => s.discardCard({ cardId: "no-such-card" })],
    ["manualCard", (s) => s.manualCard()],
    ["applyOption", (s) => s.applyOption({ buildId: "NO-SUCH-BUILD", optionId: "no-such-option" })],
    ["setSchedule", (s) => s.setSchedule({ on: true })],
  ];
  // runReview, approveReview and rejectReview are still placeholders that task 10.1 fills in, so they are left out.

  it.each(calls)("%s updates last_activity_at", async (_name, call) => {
    const stub = await newVisitor();
    expect(await stub.loadSample({})).toEqual({ ok: true });
    const old = await setLastActivity(stub, 2);

    const before = Date.now();
    await call(stub);
    const { meta } = await snapshot(stub);
    expect(meta.lastActivityAt).not.toBe(old);
    expect(meta.lastActivityAt).toBeGreaterThanOrEqual(before);
    expect(meta.lastActivityAt).toBeLessThanOrEqual(Date.now());
  });

  it("the first activity schedules one idle check, IDLE_DAYS after it", async () => {
    const stub = await newVisitor();
    expect((await snapshot(stub)).meta.lastActivityAt).toBeNull();

    await stub.getUsage();
    const { list, meta, alarm } = await snapshot(stub);
    const idle = onlySchedule(list, "idleCheck");
    expect(idle).toMatchObject({ type: "scheduled", id: meta.idleScheduleId });
    expect(meta.lastActivityAt).not.toBeNull();
    expect(idle.time).toBe(idleDueSeconds(meta.lastActivityAt ?? 0));
    expect(list).toHaveLength(1);
    expect(alarm).toBe(idle.time * 1000);
  });

  it("overlapping first activity schedules only one idle check", async () => {
    const stub = await newVisitor();
    await Promise.all([stub.getChat(), stub.getUsage(), stub.getChat(), stub.getUsage()]);
    const { list, meta } = await snapshot(stub);
    expect(onlySchedule(list, "idleCheck").id).toBe(meta.idleScheduleId);
  });

  it("later activity keeps the same idle check and doesn't add a second", async () => {
    const stub = await newVisitor();
    await stub.getUsage();
    const first = await snapshot(stub);
    const firstCheck = onlySchedule(first.list, "idleCheck");

    expect(await stub.loadSample({})).toEqual({ ok: true });
    await stub.getChat();
    expect(await stub.selectBuild({ buildId: null })).toEqual({ ok: true });
    const later = await snapshot(stub);
    const laterCheck = onlySchedule(later.list, "idleCheck");
    expect(laterCheck.id).toBe(firstCheck.id);
    expect(laterCheck.time).toBe(firstCheck.time);
    expect(later.meta.idleScheduleId).toBe(firstCheck.id);
    expect(later.meta.lastActivityAt).toBeGreaterThanOrEqual(first.meta.lastActivityAt ?? 0);
  });

  it("a scheduled review run is not visitor activity", async () => {
    const stub = await newVisitor();
    expect(await stub.loadSample({})).toEqual({ ok: true });

    // While the schedule is off, a direct call does nothing.
    const offAt = await setLastActivity(stub, 3);
    await runInDurableObject(stub, async (agent: PlanAgent) => {
      await agent.scheduledReview();
      await agent.whenIdle();
    });
    const off = await snapshot(stub);
    expect(off.meta.lastActivityAt).toBe(offAt);
    expect(off.state.schedule).toEqual(SCHEDULE_OFF);
    expect(byCallback(off.list, "scheduledReview")).toHaveLength(0);

    // While it is on, a run may start a review (task 10.1), and still doesn't count as activity.
    expect(await stub.setSchedule({ on: true })).toEqual({ ok: true });
    const onAt = await setLastActivity(stub, 3);
    await runInDurableObject(stub, async (agent: PlanAgent) => {
      await agent.scheduledReview();
      await agent.whenIdle();
    });
    const on = await snapshot(stub);
    expect(on.meta.lastActivityAt).toBe(onAt);
    expect(on.state.schedule.on).toBe(true);
    expect(byCallback(on.list, "scheduledReview")).toHaveLength(1);
  });
});

describe("Idle cleanup (Requirement 14.5)", () => {
  it("after more than IDLE_DAYS without activity, deletes all of the visitor's data and schedules", async () => {
    const name = crypto.randomUUID();
    const stub = await newVisitor(name);
    expect(await stub.loadSample({})).toEqual({ ok: true });
    expect(await stub.setSchedule({ on: true })).toEqual({ ok: true });
    const today = todayUtc();
    await runInDurableObject(stub, (_agent: PlanAgent, ctx) => {
      const sql = ctx.storage.sql;
      addChatMessage(sql, { id: crypto.randomUUID(), createdAt: Date.now(), role: "user", text: "hello", kind: "message" });
      putUsageRow(sql, { ledger: { day: today, committed: 120, reserved: {} }, calls: 1 });
      addCallRecord(sql, {
        day: today,
        kind: "answer",
        promptTokens: 900,
        completionTokens: 80,
        neurons: 120,
        ms: 450,
        estimated: false,
      });
    });

    // Everything the cleanup must delete is there first.
    const before = await snapshot(stub);
    expect(before.meta.hasPlan).toBe(true);
    expect(before.state.plan).not.toBeNull();
    expect(before.rows).toMatchObject({ ctb_chat_messages: 1, ctb_ai_usage: 1, ctb_ai_calls: 1 });
    expect(before.rows.ctb_lots).toBeGreaterThan(0);
    expect(before.rows.ctb_reviews).toBeGreaterThan(0);
    expect(onlySchedule(before.list, "scheduledReview").id).toBe(before.meta.scheduleId);
    expect(onlySchedule(before.list, "idleCheck").id).toBe(before.meta.idleScheduleId);
    expect(before.alarm).not.toBeNull();

    await runInDurableObject(stub, async (agent: PlanAgent, ctx) => {
      await agent.whenIdle();
      setMeta(ctx.storage.sql, { lastActivityAt: Date.now() - 31 * DAY_MS });
      destroyedAgents.add(agent);
      await agent.idleCheck();
    });

    const after = await snapshot(await freshInstance(name));
    expect(after.meta).toEqual({
      hasPlan: false,
      d0: null,
      loadedAt: null,
      lastActivityAt: null,
      scheduleId: null,
      idleScheduleId: null,
    });
    expect(after.state).toEqual(initialClientState());
    expect(after.rows).toEqual(Object.fromEntries(STORE_TABLES.map((t) => [t, 0])));
    expect(after.list).toEqual([]);
    expect(after.alarm).toBeNull();
  });

  it("with activity 10 days ago, reschedules the check for IDLE_DAYS after it and keeps the data", async () => {
    const stub = await newVisitor();
    expect(await stub.loadSample({})).toEqual({ ok: true });
    expect(await stub.setSchedule({ on: true })).toEqual({ ok: true });
    const before = await snapshot(stub);
    const pending = before.meta.idleScheduleId;
    expect(pending).not.toBeNull();

    const lastActivityAt = await setLastActivity(stub, 10);
    await runInDurableObject(stub, async (agent: PlanAgent) => {
      await agent.idleCheck();
    });

    const after = await snapshot(stub);
    const idle = onlySchedule(after.list, "idleCheck");
    expect(idle.id).not.toBe(pending);
    expect(idle.id).toBe(after.meta.idleScheduleId);
    expect(idle).toMatchObject({ type: "scheduled", time: idleDueSeconds(lastActivityAt) });
    // The check itself is not activity.
    expect(after.meta.lastActivityAt).toBe(lastActivityAt);

    // The plan, its stored rows and the weekly schedule are untouched.
    expect(after.meta.hasPlan).toBe(true);
    expect(after.state.plan).toEqual(before.state.plan);
    expect(after.rows).toEqual(before.rows);
    expect(onlySchedule(after.list, "scheduledReview").id).toBe(before.meta.scheduleId);
    expect(after.state.schedule).toEqual(before.state.schedule);
    expect(after.alarm).not.toBeNull();
  });
});
