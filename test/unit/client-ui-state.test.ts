import { describe, expect, it } from "vitest";
import type { ClientState, DateHistoryView, DetailLotView } from "../../src/shared/protocol";
import { TERMS } from "../../client/terms";
import {
  ackNotice,
  busyText,
  connectionBanner,
  controlsFor,
  dateHistoryText,
  LEGEND,
  lotLine,
  parseServerMessage,
  rateLimitText,
  scheduleText,
  sinceReviewIsEmpty,
  statusClass,
  TEXT,
} from "../../client/ui-state";

// Unit tests for the Board_UI's pure helpers: notice text, enabled controls (Requirement 15.4), labels built from
// server view fields (Requirements 6.2 and 6.4), and the broadcast message check.

function clientState(overrides: Partial<ClientState> = {}): ClientState {
  return {
    plan: { asOf: "2026-12-09", asOfLabel: "Wed Dec 9", d0: "2026-12-09", sampleEmail: "", chips: [] },
    board: [],
    sinceReview: null,
    selected: null,
    options: null,
    pendingCard: null,
    lastChange: null,
    review: null,
    memory: { lastReview: null, suppliers: [], decisions: [], changes: [] },
    ai: { available: true, reason: "ok" },
    schedule: { on: false, nextRun: null, nextRunLabel: null },
    busy: null,
    ...overrides,
  };
}

function lot(overrides: Partial<DetailLotView> = {}): DetailLotView {
  return {
    lotId: "PO-4480",
    po: "PO-4480",
    kind: "supplier",
    supplierName: "Kestrand Power",
    qty: 12,
    date: "2027-01-05",
    dateLabel: "Tue Jan 5",
    likelyDate: "2027-01-05",
    likelyDateLabel: "Tue Jan 5",
    pastDue: false,
    pastDueLabel: null,
    coversPromised: true,
    coversLikely: true,
    dateHistory: null,
    ...overrides,
  };
}

describe("rateLimitText", () => {
  it("states the seconds to wait", () => {
    expect(rateLimitText(60)).toBe("Too many requests. Try again in 60 seconds.");
    expect(rateLimitText(1)).toBe("Too many requests. Try again in 1 second.");
  });

  it("rounds up, waits at least 1 second, and reads a missing value as 60", () => {
    expect(rateLimitText(0.2)).toBe("Too many requests. Try again in 1 second.");
    expect(rateLimitText(29.1)).toBe("Too many requests. Try again in 30 seconds.");
    expect(rateLimitText(undefined)).toBe("Too many requests. Try again in 60 seconds.");
    expect(rateLimitText(Number.NaN)).toBe("Too many requests. Try again in 60 seconds.");
  });
});

describe("ackNotice", () => {
  it("is null for a success", () => {
    expect(ackNotice({ ok: true })).toBeNull();
  });

  it("uses the rate-limit text for RATE_LIMITED", () => {
    const ack = { ok: false, code: "RATE_LIMITED", message: "x", retryAfterSec: 30 } as const;
    expect(ackNotice(ack)).toBe("Too many requests. Try again in 30 seconds.");
  });

  it("shows the agent's message for other refusals, with a fallback for an empty one", () => {
    expect(ackNotice({ ok: false, code: "BUSY", message: "Another action is still running." })).toBe(
      "Another action is still running.",
    );
    expect(ackNotice({ ok: false, code: "INTERNAL", message: "  " })).toBe(TEXT.refused);
  });
});

describe("controlsFor", () => {
  it("disables every control before the first state and while the socket is down", () => {
    const none = {
      loadSample: false,
      reset: false,
      runReview: false,
      schedule: false,
      selectBuild: false,
      applyOption: false,
    };
    expect(controlsFor(null, "open")).toEqual(none);
    expect(controlsFor(clientState(), "connecting")).toEqual(none);
    expect(controlsFor(clientState(), "reconnecting")).toEqual(none);
    expect(controlsFor(clientState(), "closed")).toEqual(none);
  });

  it("enables every control for a connected, idle plan", () => {
    expect(Object.values(controlsFor(clientState(), "open")).every(Boolean)).toBe(true);
  });

  it("offers only Load sample without a plan", () => {
    expect(controlsFor(clientState({ plan: null }), "open")).toEqual({
      loadSample: true,
      reset: false,
      runReview: false,
      schedule: false,
      selectBuild: false,
      applyOption: false,
    });
  });

  it("keeps build selection while the agent is busy and blocks the rest", () => {
    const controls = controlsFor(clientState({ busy: "thinking" }), "open");
    expect(controls.selectBuild).toBe(true);
    expect([controls.loadSample, controls.reset, controls.runReview, controls.schedule, controls.applyOption]).toEqual(
      [false, false, false, false, false],
    );
  });
});

describe("status and connection text", () => {
  it("shows a banner only while reconnecting or closed", () => {
    expect(connectionBanner("open")).toBe("");
    expect(connectionBanner("connecting")).toBe("");
    expect(connectionBanner("reconnecting")).toBe("Reconnecting…");
    expect(connectionBanner("closed")).toBe(TEXT.closed);
  });

  it("names the busy states, leaving thinking to the chat panel", () => {
    expect(busyText("loading")).toBe("Loading the sample plan…");
    expect(busyText("thinking")).toBe("");
    expect(busyText(null)).toBe("");
  });

  it("gives the schedule switch its state word and next run", () => {
    expect(scheduleText({ on: false, nextRun: null, nextRunLabel: null })).toEqual({ state: "Off", next: null });
    expect(scheduleText({ on: true, nextRun: "2026-12-16", nextRunLabel: "Wed Dec 16" })).toEqual({
      state: "On",
      next: "Next run Wed Dec 16",
    });
  });

  it("defines all three statuses in the legend, each with its own pill class", () => {
    expect(LEGEND.map((item) => item.label)).toEqual(["Clear", "At risk", "Short"]);
    expect(new Set(LEGEND.map((item) => statusClass(item.status))).size).toBe(3);
  });

  it("keeps each term definition to one line", () => {
    for (const { definition } of Object.values(TERMS)) {
      expect(definition).not.toMatch(/\n/);
      expect(definition.length).toBeLessThanOrEqual(140);
    }
  });
});

describe("since-review panel", () => {
  it("is empty only with no builds and no events", () => {
    const base = { reviewDate: "2026-12-02", reviewDateLabel: "Wed Dec 2", builds: [], events: [] };
    expect(sinceReviewIsEmpty(base)).toBe(true);
    const event = {
      kind: "decision" as const,
      decisionId: "d1",
      at: 0,
      atLabel: "Wed Dec 9",
      buildId: "VNL-2072",
      text: "Decided: ship.",
    };
    expect(sinceReviewIsEmpty({ ...base, events: [event] })).toBe(false);
  });
});

describe("lotLine", () => {
  it("names the likely date only when it differs from the promised date", () => {
    expect(lotLine(lot())).toBe("PO-4480: 12 on Tue Jan 5");
    expect(lotLine(lot({ likelyDate: "2027-01-14", likelyDateLabel: "Thu Jan 14" }))).toBe(
      "PO-4480: 12 on Tue Jan 5, likely Thu Jan 14",
    );
  });

  it("describes a transfer lot", () => {
    const transfer = lot({ lotId: "TR-1", po: "TR-1", kind: "transfer", supplierName: null, qty: 56 });
    expect(lotLine(transfer)).toBe("TR-1: 56 by transfer, arriving Tue Jan 5");
  });

  it("groups thousands", () => {
    expect(lotLine(lot({ qty: 1200 }))).toBe("PO-4480: 1,200 on Tue Jan 5");
  });
});

describe("dateHistoryText", () => {
  it("lists an order's dates in order with the day each move was recorded", () => {
    const history: DateHistoryView = {
      count: 3,
      countLabel: "3 dates on this order",
      entries: [
        { date: "2026-12-22", dateLabel: "Tue Dec 22", changedOn: null, changedOnLabel: null },
        { date: "2026-12-29", dateLabel: "Tue Dec 29", changedOn: "2026-11-27", changedOnLabel: "Fri Nov 27" },
        { date: "2027-01-05", dateLabel: "Tue Jan 5", changedOn: "2026-12-06", changedOnLabel: "Sun Dec 6" },
      ],
    };
    expect(dateHistoryText(history)).toBe(
      "3 dates on this order: first promised Tue Dec 22; moved to Tue Dec 29 on Fri Nov 27; " +
        "moved to Tue Jan 5 on Sun Dec 6.",
    );
  });
});

describe("parseServerMessage", () => {
  it("accepts each broadcast message type", () => {
    const message = { id: "m1", createdAt: 0, role: "assistant", text: "Hi", kind: "answer" };
    const frames = [
      { type: "chat-delta", messageId: "m1", delta: "Hi" },
      { type: "chat-final", message },
      { type: "chat-replaced", message, notice: "Replaced." },
      { type: "notice", level: "warning", text: "Too many requests." },
    ];
    for (const frame of frames) {
      expect(parseServerMessage(JSON.stringify(frame))).toEqual(frame);
    }
  });

  it("ignores the SDK's own frames, malformed frames and non-text data", () => {
    expect(parseServerMessage(JSON.stringify({ type: "cf_agent_state", state: {} }))).toBeNull();
    expect(parseServerMessage(JSON.stringify({ type: "rpc", id: "1", success: true }))).toBeNull();
    expect(parseServerMessage(JSON.stringify({ type: "chat-delta", messageId: 1, delta: "x" }))).toBeNull();
    expect(parseServerMessage(JSON.stringify({ type: "chat-final", message: { id: "m1" } }))).toBeNull();
    expect(parseServerMessage(JSON.stringify({ type: "notice", level: "error", text: "x" }))).toBeNull();
    expect(parseServerMessage("{not json")).toBeNull();
    expect(parseServerMessage(new ArrayBuffer(4))).toBeNull();
    expect(parseServerMessage(JSON.stringify(["notice"]))).toBeNull();
  });
});
