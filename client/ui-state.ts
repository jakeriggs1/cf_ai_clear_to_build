// The Board_UI's pure helpers: fixed interface text, which controls are enabled, notice text for refused calls, the
// broadcast message check, and a few labels built from server view fields.
//
// This file has no DOM access, so the unit tests run it in Node and the server's tsconfig can type-check it. The
// renderers in ./render use it for every sentence they show that doesn't come from the server. Dates are never
// computed here: every date label comes from the server (Requirement 5.5).

import type {
  Ack,
  BusyKind,
  ClientState,
  DateHistoryView,
  DetailLotView,
  EventView,
  ScheduleView,
  ServerMessage,
  SinceReviewView,
  Status,
} from "../src/shared/protocol";

/** Where the WebSocket to the Plan_Agent stands. "closed" means it won't reconnect by itself. */
export type ConnectionPhase = "connecting" | "open" | "reconnecting" | "closed";

/** Interface text that isn't built from server data (Requirement 21.2 and the design's state messages table). */
export const TEXT = {
  connecting: "Connecting to your plan…",
  reconnecting: "Reconnecting…",
  closed: "The connection to your plan closed. Reload the page to try again.",
  noPlan: "No plan yet. Load the sample to see eight rack builds at two partners.",
  pitch:
    "Paste a supplier's delay email and see which rack builds can still start on time, which part holds up the " +
    "rest, and what you can do about it.",
  noChanges: "Nothing has changed since the last review.",
  noReviews: "No weekly review has been published yet.",
  callFailed: "That request didn't reach your plan. Check the connection and try again.",
  refused: "That didn't work. Try again.",
  confirmLoadTitle: "Replace your current plan with the sample?",
  confirmLoadText: "Your builds, change log, decisions, reviews and chat are deleted, and the sample plan is loaded.",
  confirmResetTitle: "Delete your plan, its history and the chat?",
  confirmResetText: "The weekly schedule is turned off too. This can't be undone.",
} as const;

/** The legend under the board heading (Requirement 5.4). */
export const LEGEND: readonly { status: Status; label: string; text: string }[] = [
  { status: "Clear", label: "Clear", text: "every part arrives in time." },
  { status: "AtRisk", label: "At risk", text: "on time on promised dates, late on the supplier's usual dates." },
  { status: "Short", label: "Short", text: "late even on promised dates, or a part has no supply." },
];

/** The banner text for a connection phase, or "" while connected. The first connect is shown in the board panel. */
export function connectionBanner(phase: ConnectionPhase): string {
  switch (phase) {
    case "reconnecting":
      return TEXT.reconnecting;
    case "closed":
      return TEXT.closed;
    case "connecting":
    case "open":
      return "";
  }
}

/**
 * The page status line for what the agent is doing. "thinking" is left out on purpose: the chat panel shows
 * "Reading your message…" next to the message it belongs to.
 */
export function busyText(busy: BusyKind | null): string {
  switch (busy) {
    case "loading":
      return "Loading the sample plan…";
    case "applying":
      return "Applying the change…";
    case "reviewing":
      return "Starting the weekly review…";
    case "thinking":
    case null:
      return "";
  }
}

/** "Too many requests. Try again in 60 seconds." Seconds are rounded up and at least 1; a non-number reads as 60. */
export function rateLimitText(seconds: number | undefined): string {
  const s = typeof seconds === "number" && Number.isFinite(seconds) ? Math.max(1, Math.ceil(seconds)) : 60;
  return `Too many requests. Try again in ${s} ${s === 1 ? "second" : "seconds"}.`;
}

/** The notice for a callable's answer: null when it succeeded, otherwise the text to show. */
export function ackNotice(ack: Ack): string | null {
  if (ack.ok) return null;
  if (ack.code === "RATE_LIMITED") return rateLimitText(ack.retryAfterSec);
  const message = typeof ack.message === "string" ? ack.message.trim() : "";
  return message === "" ? TEXT.refused : message;
}

/** Which state-changing controls are enabled. Every one is off while the socket is down (Requirement 15.4). */
export interface Controls {
  loadSample: boolean;
  reset: boolean;
  runReview: boolean;
  schedule: boolean;
  selectBuild: boolean;
  applyOption: boolean;
}

export function controlsFor(state: ClientState | null, phase: ConnectionPhase): Controls {
  const ready = phase === "open" && state !== null;
  const hasPlan = ready && state.plan !== null;
  // The agent refuses these while another action runs, so they wait for it too.
  const idle = ready && state.busy === null;
  return {
    loadSample: idle,
    reset: idle && hasPlan,
    runReview: idle && hasPlan,
    schedule: idle && hasPlan,
    // Selecting a build never waits for the model, so it stays available while the agent is busy.
    selectBuild: hasPlan,
    applyOption: idle && hasPlan,
  };
}

/** The weekly schedule switch: its visible state word and the next-run line when it is on. */
export function scheduleText(schedule: ScheduleView): { state: "On" | "Off"; next: string | null } {
  if (!schedule.on) return { state: "Off", next: null };
  return { state: "On", next: schedule.nextRunLabel === null ? null : `Next run ${schedule.nextRunLabel}` };
}

/** The CSS class for a status pill. */
export function statusClass(status: Status): string {
  switch (status) {
    case "Clear":
      return "status-clear";
    case "AtRisk":
      return "status-atrisk";
    case "Short":
      return "status-short";
  }
}

/** True when the since-review panel has nothing to list. */
export function sinceReviewIsEmpty(view: SinceReviewView): boolean {
  return view.builds.length === 0 && view.events.length === 0;
}

/** The small tag in front of each event in the since-review panel. */
export function eventKindLabel(kind: EventView["kind"]): string {
  switch (kind) {
    case "lot_date":
      return "Date moved";
    case "change":
      return "Change";
    case "decision":
      return "Decision";
  }
}

/**
 * One line for an open lot in the build detail: "PO-4480: 12 on Tue Jan 5, likely Thu Jan 14", or for a transfer
 * "TR-1: 56 by transfer, arriving Thu Dec 17". The likely date is named only when it differs.
 */
export function lotLine(lot: DetailLotView): string {
  const qty = lot.qty.toLocaleString("en-US");
  if (lot.kind === "transfer") return `${lot.lotId}: ${qty} by transfer, arriving ${lot.dateLabel}`;
  const likely = lot.likelyDate === lot.date ? "" : `, likely ${lot.likelyDateLabel}`;
  return `${lot.lotId}: ${qty} on ${lot.dateLabel}${likely}`;
}

/**
 * An order's recorded dates in one sentence (Requirement 6.2): "3 dates on this order: first promised Tue Dec 22;
 * moved to Tue Dec 29 on Sat Nov 28; moved to Tue Jan 5 on Sun Dec 6."
 */
export function dateHistoryText(history: DateHistoryView): string {
  const parts = history.entries.map((entry, i) => {
    if (i === 0) return `first promised ${entry.dateLabel}`;
    return entry.changedOnLabel === null
      ? `then ${entry.dateLabel}`
      : `moved to ${entry.dateLabel} on ${entry.changedOnLabel}`;
  });
  return parts.length === 0 ? `${history.countLabel}.` : `${history.countLabel}: ${parts.join("; ")}.`;
}

const SERVER_TYPES = new Set(["chat-delta", "chat-final", "chat-replaced", "notice"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isChatMessage(value: unknown): boolean {
  return (
    isRecord(value) &&
    typeof value.id === "string" &&
    typeof value.text === "string" &&
    (value.role === "user" || value.role === "assistant")
  );
}

/**
 * Reads one WebSocket frame as a broadcast message from the Plan_Agent. Returns null for anything else, including
 * the SDK's own frames (state, identity and RPC replies), which the AgentClient handles.
 */
export function parseServerMessage(data: unknown): ServerMessage | null {
  if (typeof data !== "string") return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(data);
  } catch {
    return null;
  }
  if (!isRecord(parsed) || typeof parsed.type !== "string" || !SERVER_TYPES.has(parsed.type)) return null;
  switch (parsed.type) {
    case "chat-delta":
      return typeof parsed.messageId === "string" && typeof parsed.delta === "string"
        ? (parsed as unknown as ServerMessage)
        : null;
    case "chat-final":
      return isChatMessage(parsed.message) ? (parsed as unknown as ServerMessage) : null;
    case "chat-replaced":
      return isChatMessage(parsed.message) && typeof parsed.notice === "string"
        ? (parsed as unknown as ServerMessage)
        : null;
    default:
      return (parsed.level === "info" || parsed.level === "warning") && typeof parsed.text === "string"
        ? (parsed as unknown as ServerMessage)
        : null;
  }
}
