import { afterEach, describe, expect, it, vi } from "vitest";
import { buildLogRecord, formatLogRecord, log, logError } from "../../src/shared/log";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("buildLogRecord", () => {
  it("keeps every allowed field", () => {
    const record = buildLogRecord("ai_call", {
      kind: "route",
      ms: 812,
      in: 1490,
      out: 176,
      neurons: 76,
      code: "OK",
      step: "draft-1",
      status: "complete",
      v: "3f2a9c1e",
    });
    expect(record).toEqual({
      evt: "ai_call",
      kind: "route",
      ms: 812,
      in: 1490,
      out: 176,
      neurons: 76,
      code: "OK",
      step: "draft-1",
      status: "complete",
      v: "3f2a9c1e",
    });
  });

  it("drops keys that are not on the allowlist", () => {
    const record = buildLogRecord("chat_message", {
      kind: "update",
      text: "PO-4471 moves to the 16th",
      ip: "203.0.113.7",
    });
    expect(record).toEqual({ evt: "chat_message", kind: "update" });
  });

  it("cuts the visitor id to 8 characters", () => {
    const record = buildLogRecord("connect", { v: "3f2a9c1e-7b4d-4e2a-9c1f-0a1b2c3d4e5f" });
    expect(record.v).toBe("3f2a9c1e");
  });

  it("drops nested objects, arrays and other non-primitive values", () => {
    const record = buildLogRecord("ai_call", {
      kind: { text: "pasted email" },
      code: ["a", "b"],
      ms: Number.NaN,
      in: Number.POSITIVE_INFINITY,
      out: null,
      neurons: undefined,
      v: 12345678901,
      status: true,
    });
    expect(record).toEqual({ evt: "ai_call", status: true });
  });

  it("keeps the evt argument over an evt field", () => {
    expect(buildLogRecord("ai_call", { evt: "something else" }).evt).toBe("ai_call");
  });
});

describe("log and logError", () => {
  it("log writes one JSON line with console.log", () => {
    const spy = vi.spyOn(console, "log").mockImplementation(() => {});
    log("ai_call", { kind: "route", ms: 812, text: "dropped" });
    expect(spy).toHaveBeenCalledTimes(1);
    const line = spy.mock.calls[0]?.[0] as string;
    expect(line).toBe(formatLogRecord("ai_call", { kind: "route", ms: 812 }));
    expect(line).not.toContain("\n");
    expect(JSON.parse(line)).toEqual({ evt: "ai_call", kind: "route", ms: 812 });
  });

  it("logError writes the same filtered line with console.error", () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    logError("step_failed", { step: "publish", detail: { stack: "..." } });
    expect(spy).toHaveBeenCalledTimes(1);
    expect(JSON.parse(spy.mock.calls[0]?.[0] as string)).toEqual({ evt: "step_failed", step: "publish" });
  });
});
