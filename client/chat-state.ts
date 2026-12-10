// The chat panel's pure helpers (task 12.5): the message list and how broadcasts change it, the history merge after
// getChat, the chat box's counter and send rules, the notes under answers and explanations, the model-unavailable
// notice, and the change card's edit form with the editCard payload it builds.
//
// No DOM here, so the unit tests run it in Node and the server's tsconfig type-checks it. render/chat.ts and
// render/card.ts build the elements from these values.

import type {
  AiAvailability,
  BusyKind,
  CardView,
  ChangeFields,
  ChatMessage,
  CheckView,
  ServerMessage,
} from "../src/shared/protocol";
import type { ConnectionPhase } from "./ui-state";

/** The longest message the Plan_Agent reads (Requirement 17.5): the agent's MAX_INPUT_CHARS. */
export const MAX_INPUT_CHARS = 4000;

/** The client keeps at most this many messages, the newest. getChat returns the last 100. */
export const CHAT_KEEP = 200;

/** An empty assistant message in the history counts as still streaming for this long after it was created. */
export const STREAM_STALE_MS = 120_000;

/** A split has 2 to 4 deliveries (the change schema's MIN_SPLIT_PARTS and MAX_SPLIT_PARTS). */
export const MIN_SPLITS = 2;
export const MAX_SPLITS = 4;

function qty(n: number): string {
  return n.toLocaleString("en-US");
}

/** The chat panel's fixed text (Requirement 21.2 and the design's state messages table). */
export const CHAT_TEXT = {
  empty: "Paste a supplier or partner update, or ask about a build.",
  noPlan: "Load the sample plan first. Then paste a supplier or partner update here, or ask about a build.",
  thinking: "Reading your message…",
  writing: "Writing…",
  /** The same text as the server's replacedNotice(), for a replaced explanation read back from the history. */
  replaced:
    "The written explanation used numbers that are not in the plan, so it was replaced with the calculated summary.",
  inputLabel: "Message",
  sendHint: "Ctrl+Enter sends (Cmd+Enter on a Mac). Enter starts a new line.",
  suggestions: "Try one of these",
  pasteSample: "Paste sample email",
  manualCard: "Enter a change by hand",
  cardHeading: "What I understood",
  cardSource: "The message it came from",
  cardManual: "Entered by hand.",
  applyOff: "Apply is off until every check passes. Use Edit to fix the change.",
  editLead: "Change the fields, then save. The plan checks run again before Apply is turned on.",
} as const;

// ---------------------------------------------------------------------------------------------------------------
// The message list
// ---------------------------------------------------------------------------------------------------------------

/** A chat message as the panel holds it. */
export interface ChatEntry extends ChatMessage {
  /** True while the reply is still streaming. */
  streaming: boolean;
  /** The notice that came with a "chat-replaced" message (Requirement 10.5). */
  notice?: string;
}

function trim(entries: ChatEntry[]): ChatEntry[] {
  return entries.length > CHAT_KEEP ? entries.slice(entries.length - CHAT_KEEP) : entries;
}

function upsert(entries: readonly ChatEntry[], entry: ChatEntry): ChatEntry[] {
  const i = entries.findIndex((e) => e.id === entry.id);
  if (i < 0) return trim([...entries, entry]);
  const next = entries.slice();
  next[i] = entry;
  return next;
}

/**
 * The list after one broadcast (Requirement 21.1):
 * - "chat-delta" appends its text to the message with that id. A delta for an id not in the list starts a new
 *   assistant message at the end. A delta for a message that has already finished is ignored.
 * - "chat-final" and "chat-replaced" put the stored message in place of the streamed one, or add it at the end. A
 *   replaced explanation keeps its notice.
 * - "notice" doesn't change the list.
 * Returns the same array when nothing changed.
 */
export function applyServerMessage(
  entries: readonly ChatEntry[],
  message: ServerMessage,
  now: number,
): readonly ChatEntry[] {
  switch (message.type) {
    case "chat-delta": {
      const i = entries.findIndex((e) => e.id === message.messageId);
      if (i < 0) {
        return trim([
          ...entries,
          {
            id: message.messageId,
            createdAt: now,
            role: "assistant",
            text: message.delta,
            kind: "streaming",
            streaming: true,
          },
        ]);
      }
      const current = entries[i];
      if (current === undefined || (!current.streaming && current.text !== "")) return entries;
      return upsert(entries, { ...current, text: current.text + message.delta, streaming: true });
    }
    case "chat-final":
      return upsert(entries, { ...message.message, streaming: false });
    case "chat-replaced":
      return upsert(entries, { ...message.message, streaming: false, notice: message.notice });
    case "notice":
      return entries;
  }
}

/** A message read back with getChat. An empty assistant message is a reply still streaming, unless it is old. */
export function fromHistory(message: ChatMessage, now: number): ChatEntry {
  const streaming = message.role === "assistant" && message.text === "" && now - message.createdAt < STREAM_STALE_MS;
  return { ...message, streaming };
}

/**
 * The list after getChat (Requirement 15.3). `live` holds the messages that broadcasts touched while the call ran:
 * each replaces the fetched message with its id, since it is newer, and the ones getChat didn't return yet are kept
 * at the end. Every other message the panel held is dropped, so a plan reset or reload on the server clears them.
 */
export function mergeHistory(fetched: readonly ChatMessage[], live: readonly ChatEntry[], now: number): ChatEntry[] {
  const liveById = new Map(live.map((e) => [e.id, e]));
  const fetchedIds = new Set(fetched.map((m) => m.id));
  const merged = fetched.map((m) => liveById.get(m.id) ?? fromHistory(m, now));
  for (const e of live) if (!fetchedIds.has(e.id)) merged.push(e);
  return trim(merged);
}

/** Whether a message is shown: one with text, or a reply that is still streaming. */
export function isShown(entry: ChatEntry): boolean {
  return entry.text !== "" || entry.streaming;
}

/** The note under an explanation that was replaced with the template text (Requirement 10.5), or null. */
export function replacedNote(entry: ChatEntry): string | null {
  if (entry.notice !== undefined && entry.notice.trim() !== "") return entry.notice;
  return entry.meta?.replaced === true ? CHAT_TEXT.replaced : null;
}

/** The note on an answer with numbers the Fact_Checker couldn't match (Requirement 10.6), or null. */
export function unverifiedNote(numbers: readonly string[] | undefined): string | null {
  if (numbers === undefined || numbers.length === 0) return null;
  if (numbers.length === 1) return `This number doesn't match the plan: ${numbers[0]}.`;
  return `These numbers don't match the plan: ${numbers.join(", ")}.`;
}

// ---------------------------------------------------------------------------------------------------------------
// The chat box
// ---------------------------------------------------------------------------------------------------------------

/** "0/4,000". */
export function counterText(length: number, max: number = MAX_INPUT_CHARS): string {
  return `${qty(length)}/${qty(max)}`;
}

/** The line shown while the message is over the limit (Requirement 17.5). */
export function overLimitText(max: number = MAX_INPUT_CHARS): string {
  return `${qty(max)} characters at most. Shorten the message to send it.`;
}

export interface SendContext {
  text: string;
  phase: ConnectionPhase;
  hasPlan: boolean;
  busy: BusyKind | null;
  /** A sendMessage call from this tab is still running. */
  sending: boolean;
  max?: number;
}

/** Send is on with a connection, a plan, an idle agent, and a message that isn't blank or over the limit. */
export function canSend(c: SendContext): boolean {
  const max = c.max ?? MAX_INPUT_CHARS;
  return (
    c.phase === "open" && c.hasPlan && c.busy === null && !c.sending && c.text.trim() !== "" && c.text.length <= max
  );
}

/** The parts of a keyboard event the shortcut reads. */
export interface KeyLike {
  key: string;
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
  isComposing?: boolean;
}

/** Ctrl+Enter or Cmd+Enter sends; plain Enter is a new line, since pasted emails have many lines. */
export function isSendShortcut(e: KeyLike): boolean {
  return e.key === "Enter" && (e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.isComposing !== true;
}

// ---------------------------------------------------------------------------------------------------------------
// Model availability
// ---------------------------------------------------------------------------------------------------------------

const UNAVAILABLE_WHY: Readonly<Record<AiAvailability["reason"], string>> = {
  budget: "daily limit reached, resets at 00:00 UTC",
  quota: "daily AI allowance used up, resets at 00:00 UTC",
  error: "the model call failed",
  rate: "too many requests this minute",
  ok: "the model call failed",
};

/**
 * The notice near the chat box while model-written text is unavailable (Requirement 16.2), in the same words as the
 * server's modelUnavailableNotice: "Written explanations are unavailable right now (daily limit reached, resets at
 * 00:00 UTC). Every number on this page is still calculated."
 */
export function modelUnavailableText(ai: AiAvailability): string {
  return (
    `Written explanations are unavailable right now (${UNAVAILABLE_WHY[ai.reason]}). ` +
    "Every number on this page is still calculated."
  );
}

/** Whether to show that notice: the model is unavailable and its `until` time, if any, hasn't passed. */
export function aiNoticeShown(ai: AiAvailability, now: number): boolean {
  return !ai.available && (ai.until === undefined || now < ai.until);
}

// ---------------------------------------------------------------------------------------------------------------
// The change card
// ---------------------------------------------------------------------------------------------------------------

export type ChangeType = ChangeFields["type"];

/** The change types in the Edit form's type list, in plain words. */
export const CHANGE_TYPE_OPTIONS: readonly { type: ChangeType; label: string }[] = [
  { type: "lot_date", label: "A lot's date moves" },
  { type: "lot_split", label: "A lot splits into deliveries" },
  { type: "lot_qty", label: "A lot's quantity changes" },
  { type: "lot_received", label: "A lot was received" },
  { type: "new_lot", label: "A new delivery on a PO" },
  { type: "build_start", label: "A build's planned start moves" },
  { type: "build_racks", label: "A build's rack count changes" },
];

/** A field of the Edit form. "lot.po" is `lot.po` in the change; the others are top-level fields. */
export type FieldKey =
  | "lot.po"
  | "lot.part"
  | "lot.partner"
  | "lot.current_date"
  | "new_date"
  | "new_qty"
  | "qty"
  | "date"
  | "po"
  | "part"
  | "partner"
  | "build"
  | "racks";

export interface FieldSpec {
  key: FieldKey;
  label: string;
  input: "text" | "date" | "number";
  /** Shown as "(optional)"; the plan checks name every field a type needs. */
  optional?: boolean;
  /** The change schema's limit for text fields. */
  maxLength?: number;
}

const LOT_FIELDS: readonly FieldSpec[] = [
  { key: "lot.po", label: "PO number", input: "text", maxLength: 20 },
  { key: "lot.part", label: "Part", input: "text", optional: true, maxLength: 20 },
  { key: "lot.partner", label: "Partner", input: "text", optional: true, maxLength: 40 },
  { key: "lot.current_date", label: "The lot's current date", input: "date", optional: true },
];

const TYPE_FIELDS: Readonly<Record<ChangeType, { fields: readonly FieldSpec[]; splits: boolean }>> = {
  lot_date: { fields: [...LOT_FIELDS, { key: "new_date", label: "New date", input: "date" }], splits: false },
  lot_split: { fields: LOT_FIELDS, splits: true },
  lot_qty: { fields: [...LOT_FIELDS, { key: "new_qty", label: "New quantity", input: "number" }], splits: false },
  lot_received: {
    fields: [
      ...LOT_FIELDS,
      { key: "qty", label: "Quantity received", input: "number" },
      { key: "date", label: "Received on", input: "date" },
    ],
    splits: false,
  },
  new_lot: {
    fields: [
      { key: "po", label: "PO number", input: "text", maxLength: 20 },
      { key: "part", label: "Part", input: "text", maxLength: 20 },
      { key: "partner", label: "Partner", input: "text", maxLength: 40 },
      { key: "qty", label: "Quantity", input: "number" },
      { key: "date", label: "Promised date", input: "date" },
    ],
    splits: false,
  },
  build_start: {
    fields: [
      { key: "build", label: "Build", input: "text", maxLength: 20 },
      { key: "new_date", label: "New planned start", input: "date" },
    ],
    splits: false,
  },
  build_racks: {
    fields: [
      { key: "build", label: "Build", input: "text", maxLength: 20 },
      { key: "racks", label: "Racks", input: "number" },
    ],
    splits: false,
  },
};

/** The fields the Edit form shows for a change type, and whether it has split deliveries. */
export function fieldsFor(type: ChangeType): { fields: readonly FieldSpec[]; splits: boolean } {
  return TYPE_FIELDS[type];
}

export interface SplitForm {
  qty: string;
  date: string;
}

/** One change in the Edit form: every value as the text in its input. */
export interface ChangeForm {
  type: ChangeType;
  /** Values for every field typed so far, also those of other types, so switching the type back keeps them. */
  values: Partial<Record<FieldKey, string>>;
  /** At least MIN_SPLITS rows, at most MAX_SPLITS. Used only for lot_split. */
  splits: SplitForm[];
  /** Number fields whose input the browser couldn't read as a number ("new_qty", "splits.1.qty"). */
  unreadable?: string[];
}

function text(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return "";
}

function blankSplits(): SplitForm[] {
  return Array.from({ length: MIN_SPLITS }, () => ({ qty: "", date: "" }));
}

/** A blank form for a change type. */
export function emptyChangeForm(type: ChangeType = "lot_date"): ChangeForm {
  return { type, values: {}, splits: blankSplits() };
}

/** The Edit form for a stored change: its fields as text, and its split deliveries padded to two rows. */
export function formFromChange(change: ChangeFields): ChangeForm {
  const known = CHANGE_TYPE_OPTIONS.some((o) => o.type === change.type);
  const values: Partial<Record<FieldKey, string>> = {};
  const set = (key: FieldKey, value: unknown): void => {
    const t = text(value);
    if (t !== "") values[key] = t;
  };
  set("lot.po", change.lot?.po);
  set("lot.part", change.lot?.part);
  set("lot.partner", change.lot?.partner);
  set("lot.current_date", change.lot?.current_date);
  set("new_date", change.new_date);
  set("new_qty", change.new_qty);
  set("qty", change.qty);
  set("date", change.date);
  set("po", change.po);
  set("part", change.part);
  set("partner", change.partner);
  set("build", change.build);
  set("racks", change.racks);
  const splits = (change.splits ?? []).slice(0, MAX_SPLITS).map((s) => ({ qty: text(s.qty), date: text(s.date) }));
  while (splits.length < MIN_SPLITS) splits.push({ qty: "", date: "" });
  return { type: known ? change.type : "lot_date", values, splits };
}

/** A problem the form finds before calling editCard. */
export interface FormError {
  /** The change's position on the card, from 0. */
  index: number;
  /** The field: a FieldKey, "splits" or "splits.1.qty". */
  field: string;
  message: string;
}

export type EditPayload = { ok: true; changes: ChangeFields[] } | { ok: false; errors: FormError[] };

/**
 * The editCard changes from the form (Requirement 8.4). Only the fields of each change's type are read. An empty
 * field is left out, so the plan checks name it as missing; quantities go as numbers. editCard refuses the whole
 * edit when a quantity isn't a number, when a lot reference has no PO number, or when a split has one delivery or
 * a delivery without both a quantity and a date, so those are reported here instead and nothing is sent.
 */
export function buildEditPayload(forms: readonly ChangeForm[]): EditPayload {
  const errors: FormError[] = [];
  const changes = forms.map((form, index) => changeFromForm(form, index, errors));
  return errors.length > 0 ? { ok: false, errors } : { ok: true, changes };
}

function changeFromForm(form: ChangeForm, index: number, errors: FormError[]): ChangeFields {
  const change: ChangeFields = { type: form.type };
  const fields = change as unknown as Record<string, unknown>;
  const { fields: specs, splits } = fieldsFor(form.type);
  const unreadable = new Set(form.unreadable ?? []);
  const lot: { po?: string; part?: string; partner?: string; current_date?: string } = {};

  for (const spec of specs) {
    if (unreadable.has(spec.key)) {
      errors.push({ index, field: spec.key, message: `${spec.label} must be a number.` });
      continue;
    }
    const raw = (form.values[spec.key] ?? "").trim();
    if (raw === "") continue;
    let value: string | number = raw;
    if (spec.input === "number") {
      const n = Number(raw);
      if (!Number.isFinite(n)) {
        errors.push({ index, field: spec.key, message: `${spec.label} must be a number.` });
        continue;
      }
      value = n;
    }
    if (spec.key.startsWith("lot.")) lot[spec.key.slice(4) as keyof typeof lot] = raw;
    else fields[spec.key] = value;
  }

  if (Object.keys(lot).length > 0) {
    if (lot.po === undefined) {
      errors.push({ index, field: "lot.po", message: "Enter the lot's PO number." });
    } else {
      change.lot = { po: lot.po };
      if (lot.part !== undefined) change.lot.part = lot.part;
      if (lot.partner !== undefined) change.lot.partner = lot.partner;
      if (lot.current_date !== undefined) change.lot.current_date = lot.current_date;
    }
  }

  if (splits) {
    const out: { qty: number; date: string }[] = [];
    let used = 0;
    let ok = true;
    form.splits.slice(0, MAX_SPLITS).forEach((row, i) => {
      const n = i + 1;
      const qtyField = `splits.${i}.qty`;
      const qtyText = row.qty.trim();
      const date = row.date.trim();
      const badQty = unreadable.has(qtyField);
      if (qtyText === "" && date === "" && !badQty) return;
      used++;
      const amount = Number(qtyText);
      if (badQty || (qtyText !== "" && !Number.isFinite(amount))) {
        errors.push({ index, field: qtyField, message: `Delivery ${n}: the quantity must be a number.` });
        ok = false;
      } else if (qtyText === "") {
        errors.push({ index, field: qtyField, message: `Delivery ${n} needs a quantity.` });
        ok = false;
      }
      if (date === "") {
        errors.push({ index, field: `splits.${i}.date`, message: `Delivery ${n} needs a date.` });
        ok = false;
      }
      if (ok) out.push({ qty: amount, date });
    });
    if (used === 1) {
      errors.push({ index, field: "splits", message: `A split needs at least ${MIN_SPLITS} deliveries.` });
    } else if (ok && out.length >= MIN_SPLITS) {
      change.splits = out;
    }
  }
  return change;
}

/** The failed checks of one change on the card. */
export function checksFor(card: CardView, index: number): CheckView[] {
  return card.checks.filter((c) => c.index === index);
}

/** The failed checks that belong to no single change, such as too many changes. */
export function cardChecks(card: CardView): CheckView[] {
  return card.checks.filter((c) => !Number.isInteger(c.index) || c.index < 0 || c.index >= card.changes.length);
}
