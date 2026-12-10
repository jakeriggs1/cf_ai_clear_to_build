import { describe, expect, it } from "vitest";
import type { CardView, ChangeFields, ChatMessage, ServerMessage } from "../../src/shared/protocol";
import { modelUnavailableNotice, replacedNotice } from "../../src/text/templates";
import {
  aiNoticeShown,
  applyServerMessage,
  buildEditPayload,
  canSend,
  cardChecks,
  CHAT_KEEP,
  CHAT_TEXT,
  checksFor,
  counterText,
  emptyChangeForm,
  formFromChange,
  fromHistory,
  isSendShortcut,
  isShown,
  MAX_INPUT_CHARS,
  mergeHistory,
  modelUnavailableText,
  overLimitText,
  replacedNote,
  STREAM_STALE_MS,
  unverifiedNote,
  type ChatEntry,
  type SendContext,
} from "../../client/chat-state";

// Unit tests for the chat panel's pure helpers (task 12.5): streamed deltas and final messages in the message list
// (Requirements 21.1 and 10.5), the history merge (Requirement 15.3), the counter and send rules (Requirement 17.5),
// the notes on replaced and unverified replies (Requirements 10.5 and 10.6), the model-unavailable notice
// (Requirement 16.2), and the editCard payload the Edit form builds (Requirement 8.4).

const NOW = 1_800_000_000_000;

function message(overrides: Partial<ChatMessage> = {}): ChatMessage {
  return { id: "m1", createdAt: NOW - 1000, role: "assistant", text: "Hello.", kind: "answer", ...overrides };
}

function entry(overrides: Partial<ChatEntry> = {}): ChatEntry {
  return { ...message(), streaming: false, ...overrides };
}

const delta = (messageId: string, text: string): ServerMessage => ({ type: "chat-delta", messageId, delta: text });

describe("applyServerMessage", () => {
  it("starts a new streaming assistant message for a delta with an unknown id", () => {
    const before = [entry({ id: "u1", role: "user", text: "Why?", kind: "question" })];
    const after = applyServerMessage(before, delta("a1", "VNL-2071 is "), NOW);
    expect(after).toHaveLength(2);
    expect(after[1]).toMatchObject({ id: "a1", role: "assistant", text: "VNL-2071 is ", streaming: true });
    expect(after[1]?.createdAt).toBe(NOW);
    expect(before).toHaveLength(1);
  });

  it("appends deltas to the live message, and the final text replaces the streamed text", () => {
    let list = applyServerMessage([], delta("a1", "Venlo has 40 "), NOW);
    list = applyServerMessage(list, delta("a1", "optics on hand."), NOW);
    expect(list[0]?.text).toBe("Venlo has 40 optics on hand.");
    list = applyServerMessage(
      list,
      { type: "chat-final", message: message({ id: "a1", text: "Venlo has 40 OPT-SR8 on hand.", kind: "explanation" }) },
      NOW,
    );
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ text: "Venlo has 40 OPT-SR8 on hand.", kind: "explanation", streaming: false });
  });

  it("ignores a delta for a message that has finished", () => {
    const list = [entry({ id: "a1", text: "Done." })];
    expect(applyServerMessage(list, delta("a1", " more"), NOW)).toBe(list);
  });

  it("keeps the notice of a replaced explanation", () => {
    const list = applyServerMessage([], delta("a1", "Made-up 773 optics."), NOW);
    const next = applyServerMessage(
      list,
      {
        type: "chat-replaced",
        message: message({ id: "a1", text: "Template text.", kind: "explanation", meta: { replaced: true } }),
        notice: replacedNotice(),
      },
      NOW,
    );
    expect(next[0]).toMatchObject({ text: "Template text.", streaming: false, notice: replacedNotice() });
    expect(replacedNote(next[0] as ChatEntry)).toBe(replacedNotice());
  });

  it("appends a final message it hasn't seen, and leaves the list alone for a notice", () => {
    const list = applyServerMessage([], { type: "chat-final", message: message({ id: "u1", role: "user" }) }, NOW);
    expect(list).toHaveLength(1);
    const notice: ServerMessage = { type: "notice", level: "warning", text: "Too many requests." };
    expect(applyServerMessage(list, notice, NOW)).toBe(list);
  });

  it("keeps only the newest messages", () => {
    let list: readonly ChatEntry[] = [];
    for (let i = 0; i < CHAT_KEEP + 5; i++) {
      list = applyServerMessage(list, { type: "chat-final", message: message({ id: `m${i}` }) }, NOW);
    }
    expect(list).toHaveLength(CHAT_KEEP);
    expect(list[0]?.id).toBe("m5");
  });
});

describe("mergeHistory", () => {
  it("uses the fetched history, with live messages in place of their fetched copies and new ones at the end", () => {
    const fetched = [message({ id: "u1", role: "user" }), message({ id: "a1", text: "", createdAt: NOW - 500 })];
    const live = [entry({ id: "a1", text: "Streaming so far", streaming: true }), entry({ id: "u2", role: "user" })];
    const merged = mergeHistory(fetched, live, NOW);
    expect(merged.map((m) => m.id)).toEqual(["u1", "a1", "u2"]);
    expect(merged[1]).toMatchObject({ text: "Streaming so far", streaming: true });
  });

  it("drops messages that neither the history nor a live broadcast has, as after a reset", () => {
    expect(mergeHistory([], [], NOW)).toEqual([]);
  });

  it("treats a recent empty reply as streaming and hides an old one", () => {
    const recent = fromHistory(message({ text: "", createdAt: NOW - 1000 }), NOW);
    const old = fromHistory(message({ text: "", createdAt: NOW - STREAM_STALE_MS - 1 }), NOW);
    expect(recent.streaming).toBe(true);
    expect(isShown(recent)).toBe(true);
    expect(old.streaming).toBe(false);
    expect(isShown(old)).toBe(false);
    expect(fromHistory(message({ role: "user", text: "Hi" }), NOW).streaming).toBe(false);
  });
});

describe("the chat box", () => {
  const ready: SendContext = { text: "Why is VNL-2071 late?", phase: "open", hasPlan: true, busy: null, sending: false };

  it("shows the counter and the limit", () => {
    expect(counterText(0)).toBe("0/4,000");
    expect(counterText(4001)).toBe("4,001/4,000");
    expect(overLimitText()).toBe("4,000 characters at most. Shorten the message to send it.");
    expect(MAX_INPUT_CHARS).toBe(4000);
  });

  it("sends up to 4,000 characters and blocks 4,001", () => {
    expect(canSend(ready)).toBe(true);
    expect(canSend({ ...ready, text: "x".repeat(4000) })).toBe(true);
    expect(canSend({ ...ready, text: "x".repeat(4001) })).toBe(false);
  });

  it("blocks a blank message, a busy agent, a closed connection, no plan and a send in progress", () => {
    expect(canSend({ ...ready, text: "  \n " })).toBe(false);
    expect(canSend({ ...ready, busy: "thinking" })).toBe(false);
    expect(canSend({ ...ready, phase: "reconnecting" })).toBe(false);
    expect(canSend({ ...ready, hasPlan: false })).toBe(false);
    expect(canSend({ ...ready, sending: true })).toBe(false);
  });

  it("sends on Ctrl+Enter or Cmd+Enter, and keeps plain Enter for a new line", () => {
    const key = { key: "Enter", ctrlKey: false, metaKey: false, altKey: false, shiftKey: false };
    expect(isSendShortcut(key)).toBe(false);
    expect(isSendShortcut({ ...key, ctrlKey: true })).toBe(true);
    expect(isSendShortcut({ ...key, metaKey: true })).toBe(true);
    expect(isSendShortcut({ ...key, ctrlKey: true, shiftKey: true })).toBe(false);
    expect(isSendShortcut({ ...key, ctrlKey: true, isComposing: true })).toBe(false);
    expect(isSendShortcut({ ...key, key: "a", ctrlKey: true })).toBe(false);
  });
});

describe("notes and notices", () => {
  it("names the numbers that don't match the plan", () => {
    expect(unverifiedNote(["773", "9,137"])).toBe("These numbers don't match the plan: 773, 9,137.");
    expect(unverifiedNote(["773"])).toBe("This number doesn't match the plan: 773.");
    expect(unverifiedNote([])).toBeNull();
    expect(unverifiedNote(undefined)).toBeNull();
  });

  it("notes a replaced explanation read back from the history", () => {
    expect(replacedNote(entry({ meta: { replaced: true } }))).toBe(CHAT_TEXT.replaced);
    expect(CHAT_TEXT.replaced).toBe(replacedNotice());
    expect(replacedNote(entry())).toBeNull();
  });

  it("words the model-unavailable notice as the server does", () => {
    for (const reason of ["budget", "quota", "error", "rate"] as const) {
      expect(modelUnavailableText({ available: false, reason })).toBe(modelUnavailableNotice(reason));
    }
  });

  it("shows the notice until the model is expected back", () => {
    expect(aiNoticeShown({ available: true, reason: "ok" }, NOW)).toBe(false);
    expect(aiNoticeShown({ available: false, reason: "error", until: NOW + 1 }, NOW)).toBe(true);
    expect(aiNoticeShown({ available: false, reason: "error", until: NOW }, NOW)).toBe(false);
    expect(aiNoticeShown({ available: false, reason: "budget" }, NOW)).toBe(true);
  });
});

describe("the Edit form", () => {
  const split: ChangeFields = {
    type: "lot_split",
    lot: { po: "PO-4471", part: "OPT-SR8", partner: "VNL" },
    splits: [
      { qty: 72, date: "2026-12-25" },
      { qty: 48, date: "2027-01-08" },
    ],
  };

  it("gives back the stored change when nothing is edited", () => {
    expect(buildEditPayload([formFromChange(split)])).toEqual({ ok: true, changes: [split] });
    const racks: ChangeFields = { type: "build_racks", build: "VNL-2072", racks: 6 };
    expect(buildEditPayload([formFromChange(racks)])).toEqual({ ok: true, changes: [racks] });
  });

  it("leaves empty fields out and sends quantities as numbers", () => {
    const form = emptyChangeForm("lot_qty");
    form.values["lot.po"] = " PO-4480 ";
    form.values["lot.part"] = "";
    form.values.new_qty = "100";
    const payload = buildEditPayload([form]);
    expect(payload).toEqual({ ok: true, changes: [{ type: "lot_qty", lot: { po: "PO-4480" }, new_qty: 100 }] });
    if (payload.ok) expect(typeof payload.changes[0]?.new_qty).toBe("number");
  });

  it("sends a blank change with only its type, so the plan checks name the missing fields", () => {
    expect(buildEditPayload([emptyChangeForm()])).toEqual({ ok: true, changes: [{ type: "lot_date" }] });
    const form = emptyChangeForm("lot_split");
    expect(buildEditPayload([form])).toEqual({ ok: true, changes: [{ type: "lot_split" }] });
  });

  it("reads only the fields of the chosen type", () => {
    const form = formFromChange({ type: "lot_date", lot: { po: "PO-4480" }, new_date: "2027-01-12" });
    form.type = "build_racks";
    form.values.build = "RNO-1044";
    expect(buildEditPayload([form])).toEqual({ ok: true, changes: [{ type: "build_racks", build: "RNO-1044" }] });
  });

  it("reports what editCard would refuse instead of sending it", () => {
    const notNumber = emptyChangeForm("build_racks");
    notNumber.values.racks = "six";
    const unreadable = emptyChangeForm("lot_qty");
    unreadable.unreadable = ["new_qty"];
    const noPo = emptyChangeForm("lot_date");
    noPo.values["lot.part"] = "OPT-SR8";
    const payload = buildEditPayload([notNumber, unreadable, noPo]);
    expect(payload.ok).toBe(false);
    if (payload.ok) return;
    expect(payload.errors).toEqual([
      { index: 0, field: "racks", message: "Racks must be a number." },
      { index: 1, field: "new_qty", message: "New quantity must be a number." },
      { index: 2, field: "lot.po", message: "Enter the lot's PO number." },
    ]);
  });

  it("checks split deliveries: each needs a quantity and a date, and a split needs two", () => {
    const one = formFromChange(split);
    one.splits = [{ qty: "72", date: "2026-12-25" }, { qty: "", date: "" }];
    const missing = formFromChange(split);
    missing.splits = [{ qty: "72", date: "" }, { qty: "", date: "2027-01-08" }];
    const payload = buildEditPayload([one, missing]);
    expect(payload.ok).toBe(false);
    if (payload.ok) return;
    expect(payload.errors.map((e) => [e.index, e.field])).toEqual([
      [0, "splits"],
      [1, "splits.0.date"],
      [1, "splits.1.qty"],
    ]);
    expect(payload.errors[0]?.message).toBe("A split needs at least 2 deliveries.");
  });

  it("pads a change's deliveries to two rows and turns numbers into text", () => {
    const form = formFromChange({ type: "lot_split", lot: { po: "PO-4471" }, splits: [{ qty: 72, date: "2026-12-25" }] });
    expect(form.splits).toEqual([
      { qty: "72", date: "2026-12-25" },
      { qty: "", date: "" },
    ]);
    expect(formFromChange({ type: "new_lot", qty: 48 }).values).toEqual({ qty: "48" });
  });
});

describe("card checks", () => {
  it("splits the checks by change, with the rest for the whole card", () => {
    const card: CardView = {
      cardId: "c1",
      createdAt: NOW,
      sourceText: "",
      sourceTruncated: false,
      manual: false,
      changes: [{ type: "lot_date" }],
      lines: ["Lot date change"],
      checks: [
        { index: 0, code: "MISSING_FIELD", field: "lot", message: "A lot date change needs the lot." },
        { index: 5, code: "TOO_MANY_CHANGES", message: "A card holds at most 5 changes." },
      ],
      applyEnabled: false,
    };
    expect(checksFor(card, 0).map((c) => c.code)).toEqual(["MISSING_FIELD"]);
    expect(cardChecks(card).map((c) => c.code)).toEqual(["TOO_MANY_CHANGES"]);
  });
});
