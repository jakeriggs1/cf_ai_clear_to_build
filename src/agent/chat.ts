// The chat pipeline (see "Chat pipeline" in the design): reading a pasted update into a change card, the card's
// Edit, Apply and Discard, streamed answers to questions, and the streamed explanations of an applied change, of a
// build's fix options and of an applied fix (Requirements 7 to 11.11, 16, 17.2 to 17.6, 20.2, 20.3 and 21.1).
//
// What sendMessage does with one message, in order:
// 1. Size. A message over MAX_INPUT_CHARS (4,000) is refused with INPUT_TOO_LONG, and an empty one with BAD_INPUT.
//    Neither is stored, and the model is not called.
// 2. A visitor with no plan gets NO_PLAN.
// 3. Turn limits. One turn of TURN_VISITOR_LIMITER (key "v:" + Visitor_Id) and one of TURN_IP_LIMITER (key "ip:" +
//    the connection's IP hash, or "ip:none" with no connection). Over either, the message is stored, a notice is
//    broadcast, and the answer is RATE_LIMITED with retryAfterSec 60. The model is not called.
// 4. The message is stored and broadcast, and `busy` is "thinking".
// 5. Route and extract: one JSON-mode call returns kind (update, question or other) and the changes. An update's
//    changes go through validateChanges. If the answer fails the schema or a plan check, the model is asked once
//    more with the errors (Requirement 7.11). An ambiguous lot is not sent back: which lot is meant is the planner's
//    question, and a retry would invite the model to guess.
// 6. Only a message read as an update discards a pending card (Requirement 8.3); a question or any other message
//    leaves it in place. An update whose changes match more than one open lot gets a message listing the lots, and
//    no card (Requirement 7.13). Any other update becomes a pending change card. When the final answer still fails a
//    check, the card names each failed check and Apply is off until an edit passes them (Requirement 7.12).
// 7. A question gets a streamed answer written from a facts object (answerQuestion, below). Anything else gets the
//    short help text.
// 8. When the model is unavailable (budget, quota, timeout or error), or neither answer could be read, the planner
//    gets the notice and an empty change card to fill in by hand, checked by the same plan checks (Requirement 16.3).
//    A card that is already pending is kept instead, since the message was never read as an update.
//
// Answers and explanations (Requirements 9.1, 10, 11.11, 16.1, 16.2 and 21.1):
// - The model only ever reads a facts object built by code (src/ai/facts.ts). A question's lookup ids are its
//   read-only tool: filterLookup keeps the ids the plan has, and every other id goes into the facts as
//   `not_in_plan`, so the model is told what doesn't exist instead of guessing (Requirements 9.2 to 9.4 and 20.2).
// - The reply is stored first as an empty assistant message. Its pieces go to every tab as "chat-delta" messages,
//   gathered into about 40 characters or 50 ms each, and the stored text is broadcast at the end as "chat-final".
// - The full text then goes through the Fact_Checker. An answer that fails keeps its text and gets
//   `meta.unverifiedNumbers` (Requirement 10.6). An explanation that fails is replaced by the template text, with
//   `meta.replaced` and the replaced notice in a "chat-replaced" message (Requirement 10.5).
// - An explanation is its own model turn, so it takes a turn from both limiters first. When a turn limit, the budget
//   or the model refuses it, the template text is posted with one notice line. An answer that can't be written is
//   replaced by the model-unavailable notice. Everything calculated still shows either way (Requirement 16.1).
//
// Nothing here lets the model change the plan. The routing answer only ever becomes a pending card; the plan is
// written only by applyCard, which runs when the planner clicks Apply (Requirements 7.15, 20.2 and 20.3).
//
// Every stored chat message is broadcast as a "chat-final" message, so each of the visitor's tabs shows it. Log
// lines carry only codes, counts and times, never text.

import { z } from "zod";

import { runJson, runStream } from "../ai/client";
import type { AiCallOptions, AiFailure, AiJsonResult, AiResult, ModelRunner } from "../ai/client";
import { checkText, factsFrom, knownIds } from "../ai/fact-check";
import { answerFacts, changeFacts, fixFacts, optionsFacts } from "../ai/facts";
import type { OptionsFacts, SinceReviewInput as SinceReviewFactsInput } from "../ai/facts";
import { answerMessages, explainMessages, filterLookup, routeMessages } from "../ai/prompts";
import type { CallKind, ExplainFactsByKind, ExplainKind, Msg, RecentMessage } from "../ai/prompts";
import { ChangeInputSchema, parseRouteOutput, routeOutputJsonSchema } from "../ai/schemas";
import type { RouteLookup, RouteOutput } from "../ai/schemas";
import { applyChanges, ChangeError } from "../engine/apply";
import type { ApplyResult } from "../engine/apply";
import { calculate } from "../engine/calculate";
import { MAX_CHANGES } from "../engine/changes";
import type { ChangeInput, Check, ResolvedChange, ValidationResult } from "../engine/changes";
import { diff } from "../engine/diff";
import type { BuildDiff } from "../engine/diff";
import { fixOptions } from "../engine/options";
import type { FixOption, FixOptionsResult } from "../engine/options";
import type { CalculatedResult, IsoDate, Lot, Plan } from "../engine/types";
import { coerceNumbers, resolveLot, validateChanges } from "../engine/validate";
import { todayUtc } from "../shared/clock";
import { log, logError } from "../shared/log";
import type { Ack, CardView, ChangeFields, CheckView, ClientState, ErrorCode, ServerMessage } from "../shared/protocol";
import { formatDateShort, formatQty } from "../text/format";
import {
  changeExplanation,
  changeLine,
  fixExplanation,
  modelUnavailableNotice,
  optionsExplanation,
  otherReply,
  rateLimitNotice,
  replacedNotice,
} from "../text/templates";
import type { ReviewDecision, UnavailableReason } from "../text/templates";
import {
  availabilityAfter,
  budgetLedger,
  GLOBAL_BUDGET_NAME,
  parseVisitorBudget,
  quotaPause,
  recordCall,
} from "./budget";
import type { CallOutcome } from "./budget";
import {
  addChatMessage,
  addLotEvents,
  discardPending,
  getCard,
  inTransaction,
  insertCard,
  latestPublished,
  listCards,
  listChat,
  listDecisions,
  listLotEvents,
  loadPlan,
  pendingCard as storedPendingCard,
  savePlan,
  updateCard,
  updateChatMessage,
} from "./store";
import type { CardRecord, ChatMeta, ChatRecord, ChatRole } from "./store";
import {
  buildDiffViews,
  CHAT_HISTORY,
  changeSummary,
  chatMessageView,
  decisionAction,
  SOURCE_TEXT_CHARS,
} from "./view";

// ---------------------------------------------------------------------------------------------------------------
// The host
// ---------------------------------------------------------------------------------------------------------------

/** What the pipeline needs from the Plan_Agent. The agent builds one for each callable it runs. */
export interface ChatHost {
  readonly sql: SqlStorage;
  readonly storage: Pick<DurableObjectStorage, "transactionSync">;
  readonly env: Env;
  /** The Visitor_Id, which is the agent's name. */
  readonly visitorId: string;
  readonly runner: ModelRunner;
  /** The calling connection's IP hash prefix. Null when the call has no connection (Durable Object RPC, as in tests
   * and from the Review_Workflow) or the connection had no client IP. */
  readonly ipHash: string | null;
  state(): ClientState;
  /** Sets fields of the synced state without recalculating the plan. */
  patch(fields: Partial<ClientState>): void;
  /** Recalculates the plan and sets the synced state, with `fields` set first. */
  refresh(fields?: Partial<ClientState>): void;
  broadcast(message: ServerMessage): void;
  /** Records visitor activity (Requirement 14.4). */
  markActivity(): void;
}

// ---------------------------------------------------------------------------------------------------------------
// Settings and small helpers
// ---------------------------------------------------------------------------------------------------------------

/** The longest message the agent reads when MAX_INPUT_CHARS is missing or invalid (Requirement 17.6). */
export const DEFAULT_MAX_INPUT_CHARS = 4000;

/** How long a refused turn waits, in seconds. Both turn limiters count per 60 seconds. */
export const RATE_LIMIT_RETRY_SEC = 60;

/** The source text of a card started with manualCard. */
export const MANUAL_SOURCE_TEXT = "Entered by hand";

/** The longest message the agent reads, from MAX_INPUT_CHARS: a whole number of at least 1, or 4,000. */
export function maxInputChars(raw: unknown): number {
  const value =
    typeof raw === "number" ? raw : typeof raw === "string" && /^\d+$/.test(raw.trim()) ? Number(raw.trim()) : NaN;
  return Number.isSafeInteger(value) && value >= 1 ? value : DEFAULT_MAX_INPUT_CHARS;
}

const OK: Ack = { ok: true };

const NO_PLAN_TEXT = "There is no plan yet. Load the sample first.";
const BUSY_TEXT = "Another action is still running. Try again in a moment.";
const NOT_PENDING_TEXT = "That change card was already applied or discarded.";

function refusal(code: ErrorCode, message: string): Ack {
  return { ok: false, code, message };
}

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : "unknown";
}

function capitalize(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

// The source text as the state carries it: at most SOURCE_TEXT_CHARS characters.
function cut(text: string): { text: string; truncated: boolean } {
  return text.length <= SOURCE_TEXT_CHARS
    ? { text, truncated: false }
    : { text: text.slice(0, SOURCE_TEXT_CHARS), truncated: true };
}

// ---------------------------------------------------------------------------------------------------------------
// Chat messages
// ---------------------------------------------------------------------------------------------------------------

/** Stores a chat message and broadcasts it to every tab as "chat-final". Returns the stored record. */
export function postMessage(host: ChatHost, role: ChatRole, text: string, kind: string, meta: ChatMeta = {}): ChatRecord {
  const record: ChatRecord = { id: crypto.randomUUID(), createdAt: Date.now(), role, text, kind, meta };
  addChatMessage(host.sql, record);
  host.broadcast({ type: "chat-final", message: chatMessageView(record) });
  return record;
}

// ---------------------------------------------------------------------------------------------------------------
// Turn limits and model calls
// ---------------------------------------------------------------------------------------------------------------

/**
 * Takes one model-using turn from the per-visitor and per-IP limiters (Requirements 17.2 and 17.3). False when
 * either refuses; the IP limiter is not asked when the visitor limiter already refused. A limiter that throws lets
 * the turn through, and the Budget_Guard still caps model use.
 */
export async function turnAllowed(host: ChatHost): Promise<boolean> {
  try {
    const visitor = await host.env.TURN_VISITOR_LIMITER.limit({ key: `v:${host.visitorId}` });
    if (!visitor.success) return false;
    const ip = await host.env.TURN_IP_LIMITER.limit({ key: `ip:${host.ipHash ?? "none"}` });
    return ip.success;
  } catch (error) {
    logError("turn_limit_failed", { v: host.visitorId, code: errorName(error) });
    return true;
  }
}

/** The AI_Client options for one call: the kind, the visitor and global ledgers, the model and the log helper. */
export function aiOptions(host: ChatHost, kind: CallKind, today: IsoDate): AiCallOptions {
  return {
    kind,
    today,
    ledger: budgetLedger({
      sql: host.sql,
      global: host.env.BUDGET.getByName(GLOBAL_BUDGET_NAME),
      visitorBudget: parseVisitorBudget(host.env.VISITOR_DAILY_NEURONS),
    }),
    model: host.env.MODEL_ID,
    log: (evt, fields) => log(evt, { ...fields, v: host.visitorId }),
  };
}

/**
 * Runs one model call through `call`, which gets the call's options. While Workers AI's daily allocation is used up,
 * no call is made and the result is reason "quota" (Requirement 16.5). Afterwards the call's numbers are recorded
 * and the `ai` state follows the result: unavailable until 00:00 UTC for "budget" and "quota", for 60 seconds for
 * "timeout" and "error", and available again after any answer.
 */
export async function runModel<R extends AiJsonResult<unknown>>(
  host: ChatHost,
  kind: CallKind,
  today: IsoDate,
  call: (options: AiCallOptions) => Promise<R>,
): Promise<R | AiFailure> {
  const paused = quotaPause(host.state().ai, Date.now());
  if (paused !== null) return { ok: false, reason: "quota", resetsAt: paused };
  const result = await call(aiOptions(host, kind, today));
  const plain: AiJsonResult<unknown> = result;
  recordCall(host.sql, plain.usage, todayUtc());
  noteAvailability(host, plain.ok ? { ok: true } : outcomeOf(plain));
  return result;
}

function outcomeOf(result: Exclude<AiJsonResult<unknown>, { ok: true }>): CallOutcome {
  return result.reason === "invalid"
    ? { ok: false, reason: "invalid" }
    : { ok: false, reason: result.reason, ...(result.resetsAt === undefined ? {} : { resetsAt: result.resetsAt }) };
}

function noteAvailability(host: ChatHost, outcome: CallOutcome): void {
  const current = host.state().ai;
  const next = availabilityAfter(current, outcome, Date.now());
  if (JSON.stringify(next) !== JSON.stringify(current)) host.patch({ ai: next });
}

/** The notice reason for a failed call: "budget", "quota", or "error" for a timeout or any other failure. */
export function unavailableReason(failure: AiFailure): UnavailableReason {
  return failure.reason === "budget" || failure.reason === "quota" ? failure.reason : "error";
}

// ---------------------------------------------------------------------------------------------------------------
// sendMessage
// ---------------------------------------------------------------------------------------------------------------

const SendMessageArgs = z.strictObject({ text: z.string() });

/** Reads one chat message: an update becomes a change card, a question gets an answer. See the top of this file. */
export async function sendMessage(host: ChatHost, args: unknown): Promise<Ack> {
  const parsed = SendMessageArgs.safeParse(args);
  if (!parsed.success) return refusal("BAD_INPUT", "Send message takes { text: string }.");
  host.markActivity();

  const { text } = parsed.data;
  const max = maxInputChars(host.env.MAX_INPUT_CHARS);
  if (text.length > max) return refusal("INPUT_TOO_LONG", `A message can be at most ${formatQty(max)} characters.`);
  if (text.trim() === "") return refusal("BAD_INPUT", "Type a message first.");
  if (loadPlan(host.sql) === null) return refusal("NO_PLAN", NO_PLAN_TEXT);
  if (host.state().busy !== null) return refusal("BUSY", BUSY_TEXT);

  if (!(await turnAllowed(host))) {
    const notice = rateLimitNotice(RATE_LIMIT_RETRY_SEC);
    postMessage(host, "user", text, "message");
    host.broadcast({
      type: "notice",
      level: "warning",
      text: notice,
      code: "RATE_LIMITED",
      retryAfterSec: RATE_LIMIT_RETRY_SEC,
    });
    log("chat_rate_limited", { v: host.visitorId, code: "RATE_LIMITED" });
    return { ok: false, code: "RATE_LIMITED", message: notice, retryAfterSec: RATE_LIMIT_RETRY_SEC };
  }

  // The limiter calls were awaited, so another action may have started, or the plan may be gone.
  if (host.state().busy !== null) return refusal("BUSY", BUSY_TEXT);
  const plan = loadPlan(host.sql);
  if (plan === null) return refusal("NO_PLAN", NO_PLAN_TEXT);

  const started = Date.now();
  host.patch({ busy: "thinking" });
  let kind = "message";
  try {
    const userMessage = postMessage(host, "user", text, "message");
    const today = todayUtc();
    const read = await readMessage(host, plan, today, text);
    kind = await respond(host, { plan, today, text, messageId: userMessage.id }, read);
    if (kind !== "message") updateChatMessage(host.sql, userMessage.id, { kind });
    log("chat_message", { v: host.visitorId, kind, ms: Date.now() - started, status: read.kind });
    return OK;
  } catch (error) {
    logError("chat_failed", { v: host.visitorId, kind, code: errorName(error) });
    return refusal("INTERNAL", "Something went wrong reading that message. Try again.");
  } finally {
    host.patch({ busy: null });
  }
}

function discardPendingCard(host: ChatHost): void {
  discardPending(host.sql);
  if (host.state().pendingCard !== null) host.patch({ pendingCard: null });
}

/** What the routing call made of a message. */
type ReadOutcome =
  | { kind: "read"; output: RouteOutput; validation: ValidationResult | null }
  | { kind: "unreadable" }
  | { kind: "unavailable"; failure: AiFailure };

/** An answer that parsed, with its plan checks and the errors to send back for the retry. */
interface Assessed {
  output: RouteOutput;
  validation: ValidationResult | null;
  retryErrors: string[];
}

/**
 * The routing call, and the one retry when its answer fails the schema or a plan check (Requirement 7.11). The final
 * answer is the second one when it parses, otherwise the first one when that parsed. When neither parsed the message
 * is unreadable. When a call is refused or fails, the first answer is still used if it parsed.
 */
async function readMessage(host: ChatHost, plan: Plan, today: IsoDate, text: string): Promise<ReadOutcome> {
  const call = (messages: ReturnType<typeof routeMessages>) =>
    runModel(host, "route", today, (options) =>
      runJson(host.runner, options, messages, routeOutputJsonSchema, parseRouteOutput),
    );

  const first = await call(routeMessages(plan, today, text));
  let best: Assessed | null = null;
  let previous: string;
  let errors: string[];
  if (first.ok) {
    best = assess(plan, today, first.value);
    if (best.retryErrors.length === 0) return { kind: "read", output: best.output, validation: best.validation };
    previous = JSON.stringify(first.value);
    errors = best.retryErrors;
  } else if (first.reason === "invalid") {
    previous = first.raw;
    errors = first.errors;
  } else {
    return { kind: "unavailable", failure: first };
  }

  const second = await call(routeMessages(plan, today, text, { previous, errors }));
  if (second.ok) {
    const again = assess(plan, today, second.value);
    return { kind: "read", output: again.output, validation: again.validation };
  }
  if (best !== null) return { kind: "read", output: best.output, validation: best.validation };
  return second.reason === "invalid" ? { kind: "unreadable" } : { kind: "unavailable", failure: second };
}

// The plan checks of a parsed answer, and the errors that ask for a retry: every failed check except an ambiguous
// lot, and an update that lists no change.
function assess(plan: Plan, today: IsoDate, output: RouteOutput): Assessed {
  if (output.kind !== "update") return { output, validation: null, retryErrors: [] };
  if (output.changes.length === 0) {
    return {
      output,
      validation: null,
      retryErrors: ['kind is "update" but changes is empty. List each change, or set kind to "question" or "other".'],
    };
  }
  const validation = validateChanges(plan, today, output.changes);
  const retryErrors = validation.checks
    .filter((c) => c.code !== "AMBIGUOUS_LOT")
    .map((c) => `changes[${c.index}]${c.field === undefined ? "" : `.${c.field}`}: ${c.message}`);
  return { output, validation, retryErrors };
}

/** The message being answered. */
interface Incoming {
  readonly plan: Plan;
  readonly today: IsoDate;
  readonly text: string;
  /** The stored planner's message. */
  readonly messageId: string;
}

const UNREAD_KEEPS_CARD_TEXT = "I could not read that message, so your pending change card is unchanged.";

function hasPendingCard(host: ChatHost): boolean {
  return storedPendingCard(host.sql) !== null;
}

// Answers the message and returns the kind the planner's message is stored with.
async function respond(host: ChatHost, incoming: Incoming, read: ReadOutcome): Promise<string> {
  const { plan, today, text } = incoming;
  // A message that couldn't be read is not known to be an update, so a pending card stays (Requirement 8.3). The
  // planner can still edit it, or start an empty card by hand.
  if (read.kind === "unavailable") {
    const reason = unavailableReason(read.failure);
    postMessage(host, "assistant", modelUnavailableNotice(reason, read.failure.resetsAt), "notice");
    if (hasPendingCard(host)) return "message";
    offerCard(host, plan, today, text, [BLANK_CHANGE], true, "You can enter the change by hand on the card. " +
      "The same plan checks run before Apply.");
    return "message";
  }
  if (read.kind === "unreadable") {
    if (hasPendingCard(host)) {
      postMessage(host, "assistant", UNREAD_KEEPS_CARD_TEXT, "other");
      return "message";
    }
    offerCard(host, plan, today, text, [BLANK_CHANGE], true, "I could not read that message. If it is a plan " +
      "update, you can enter the change by hand on the card.");
    return "message";
  }

  const { output, validation } = read;
  if (output.kind === "question") {
    await answerQuestion(host, { plan, today, text, lookup: output.lookup, questionId: incoming.messageId });
    return "question";
  }
  if (output.kind === "other") {
    postMessage(host, "assistant", otherReply(), "other");
    return "other";
  }

  // Only a new update replaces a pending card (Requirement 8.3).
  discardPendingCard(host);
  if (validation === null || output.changes.length === 0) {
    offerCard(host, plan, today, text, [BLANK_CHANGE], true, "I could not find a change I can apply in that " +
      "message. You can enter it by hand on the card.");
    return "update";
  }
  const ambiguous = validation.checks.filter((c) => c.code === "AMBIGUOUS_LOT");
  if (ambiguous.length > 0) {
    postMessage(host, "assistant", clarifyText(plan, output.changes, ambiguous), "clarify");
    return "update";
  }
  const lead = validation.ok
    ? "Here is what I understood. Check it before applying."
    : "Here is what I understood, but some checks failed. Edit the change so it passes them, then apply it.";
  offerCard(host, plan, today, text, output.changes, false, lead, validation);
  return "update";
}

// The message for an update that matches more than one open lot: each ambiguous reference with its lots, and how to
// say which one is meant.
function clarifyText(plan: Plan, changes: readonly ChangeInput[], checks: readonly Check[]): string {
  const lines = ["That update matches more than one open lot, so I made no change card."];
  let example: string | null = null;
  const seen = new Set<number>();
  for (const check of checks) {
    if (seen.has(check.index)) continue;
    seen.add(check.index);
    const ref = changes[check.index]?.lot;
    const found = ref === undefined ? null : resolveLot(plan, ref);
    if (ref === undefined || found === null || found.kind !== "many") {
      lines.push(check.message);
      continue;
    }
    lines.push(`${ref.po.trim()} matches ${found.lotIds.length} open lots:`);
    for (const id of found.lotIds) {
      const lot = plan.lots.find((l) => l.id === id);
      if (lot === undefined) continue;
      lines.push(`- ${lotWords(plan, lot)}`);
      example ??= lot.id;
    }
  }
  const named = example === null ? "the lot id" : `the lot id, such as ${example}`;
  lines.push(`Which one do you mean? Send the update again with ${named}, or with the lot's current date.`);
  return lines.join("\n");
}

// "PO-4471.1 (PO-4471): 72 OPT-SR8 to Lowmoor Systems (Venlo), due Fri Dec 25".
function lotWords(plan: Plan, lot: Lot): string {
  const partner = plan.partners.find((p) => p.id === lot.partnerId);
  const where = partner === undefined ? lot.partnerId : `${partner.name} (${partner.city})`;
  const name = lot.id === lot.po ? lot.id : `${lot.id} (${lot.po})`;
  return `${name}: ${formatQty(lot.qtyOpen)} ${lot.partId} to ${where}, due ${formatDateShort(lot.date)}`;
}

// ---------------------------------------------------------------------------------------------------------------
// Streamed replies
// ---------------------------------------------------------------------------------------------------------------

/** Streamed pieces are sent to the tabs once this many characters have gathered... */
export const DELTA_FLUSH_CHARS = 40;

/** ...or this many milliseconds after the first piece that is still unsent, whichever comes first. */
export const DELTA_FLUSH_MS = 50;

/** Gathers a stream's pieces into "chat-delta" broadcasts for one message, so the tabs aren't sent one per token. */
interface DeltaSender {
  push(piece: string): void;
  /** Sends what has gathered. */
  flush(): void;
  /** Drops what has gathered and stops the timer. */
  stop(): void;
}

function deltaSender(host: ChatHost, messageId: string): DeltaSender {
  let buffer = "";
  let timer: ReturnType<typeof setTimeout> | null = null;
  const clear = (): void => {
    if (timer !== null) clearTimeout(timer);
    timer = null;
  };
  const flush = (): void => {
    clear();
    if (buffer === "") return;
    const delta = buffer;
    buffer = "";
    try {
      host.broadcast({ type: "chat-delta", messageId, delta });
    } catch (error) {
      // The timer runs this outside any call, so a failed send must not throw. The final text still arrives.
      logError("chat_delta_failed", { v: host.visitorId, code: errorName(error) });
    }
  };
  return {
    push(piece) {
      buffer += piece;
      if (buffer.length >= DELTA_FLUSH_CHARS) flush();
      else timer ??= setTimeout(flush, DELTA_FLUSH_MS);
    },
    flush,
    stop() {
      clear();
      buffer = "";
    },
  };
}

/** What a streamed call gave: its full text, or why there is none. */
type StreamOutcome = { ok: true; text: string } | { ok: false; failure: AiFailure };

/**
 * Runs one streamed call through runModel (so the budget, the quota pause, the call record and the `ai` state all
 * apply) and sends its pieces to the tabs as "chat-delta" messages for `messageId`. The message is not written here.
 */
async function streamInto(
  host: ChatHost,
  kind: CallKind,
  today: IsoDate,
  messages: readonly Msg[],
  messageId: string,
): Promise<StreamOutcome> {
  const sender = deltaSender(host, messageId);
  let result: AiResult<string>;
  try {
    result = await runModel(host, kind, today, (options) =>
      runStream(host.runner, options, messages, (piece) => sender.push(piece)),
    );
  } catch (error) {
    sender.stop();
    throw error;
  }
  if (!result.ok) {
    sender.stop();
    return { ok: false, failure: result };
  }
  sender.flush();
  return { ok: true, text: result.value };
}

/**
 * Stores an empty assistant message for a reply about to stream. It is not broadcast: the tabs learn of it from its
 * first "chat-delta", and get its stored text from the "chat-final" or "chat-replaced" that ends it.
 */
function startReply(host: ChatHost, kind: string, meta: ChatMeta = {}): ChatRecord {
  const record: ChatRecord = {
    id: crypto.randomUUID(),
    createdAt: Date.now(),
    role: "assistant",
    text: "",
    kind,
    meta,
  };
  addChatMessage(host.sql, record);
  return record;
}

/**
 * Stores a reply's final text, kind and meta, and broadcasts it: as "chat-replaced" with the replaced notice when
 * `meta.replaced` is set, otherwise as "chat-final". Returns null, and broadcasts nothing, when the message is no
 * longer stored, which happens when the plan was reset while the reply streamed.
 */
function finishReply(
  host: ChatHost,
  started: ChatRecord,
  text: string,
  kind: string,
  meta: ChatMeta,
): ChatRecord | null {
  if (!updateChatMessage(host.sql, started.id, { text, kind, meta })) return null;
  const done: ChatRecord = { ...started, text, kind, meta };
  const message = chatMessageView(done);
  if (meta.replaced === true) host.broadcast({ type: "chat-replaced", message, notice: replacedNotice() });
  else host.broadcast({ type: "chat-final", message });
  return done;
}

function unavailableText(failure: AiFailure): string {
  return modelUnavailableNotice(unavailableReason(failure), failure.resetsAt);
}

// ---------------------------------------------------------------------------------------------------------------
// Questions
// ---------------------------------------------------------------------------------------------------------------

/** What answerQuestion is given. */
export interface QuestionInput {
  readonly plan: Plan;
  readonly today: IsoDate;
  readonly text: string;
  /** The ids the routing answer asked to look up. */
  readonly lookup: RouteLookup;
  /** The stored question. It is left out of the earlier messages the prompt holds. */
  readonly questionId: string;
}

/** How many of the newest chat messages are read for an answer prompt. answerMessages keeps the last 6 of them. */
const RECENT_READ = 20;

/** The most applied cards and decisions since the review that an answer's facts list. */
const SINCE_REVIEW_FACTS_LIMIT = 20;

/**
 * Answers a question with a streamed reply written from the facts of the visitor's own plan (Requirements 9.1 to 9.4,
 * 9.8, 10.1 and 21.1):
 * 1. The lookup ids go through filterLookup. The ids the plan has are looked up; every other id goes into the facts
 *    as `not_in_plan`, which tells the model what doesn't exist.
 * 2. The facts hold the board, the looked-up builds, suppliers, parts and orders, and what changed since the last
 *    approved review. The prompt holds them, the last 6 earlier messages and the question.
 * 3. The answer streams to every tab. Its full text is checked by the Fact_Checker; when a number or date doesn't
 *    match, the answer is kept and stored with `meta.unverifiedNumbers` naming them (Requirement 10.6).
 * 4. When the model is refused or fails (budget, quota, timeout or error), the reply is the model-unavailable notice
 *    instead (Requirement 16.2). The turn was already counted when the message arrived.
 * Nothing here writes plan data. Returns the stored reply, or null when the chat was reset meanwhile.
 */
export async function answerQuestion(host: ChatHost, input: QuestionInput): Promise<ChatRecord | null> {
  const started = Date.now();
  const { plan, today } = input;
  const result = calculate(plan, today);
  const found = filterLookup(plan, input.lookup);
  const facts = answerFacts({
    plan,
    result,
    history: listLotEvents(host.sql),
    lookup: found,
    notInPlan: found.notInPlan,
    sinceReview: sinceReviewFacts(host.sql, result),
  });
  const messages = answerMessages(facts, recentChat(host.sql, input.questionId), input.text);

  const reply = startReply(host, "answer");
  let outcome: StreamOutcome;
  try {
    outcome = await streamInto(host, "answer", today, messages, reply.id);
  } catch (error) {
    logError("chat_answer_failed", { v: host.visitorId, kind: "answer", code: errorName(error) });
    return finishReply(host, reply, modelUnavailableNotice("error"), "notice", {});
  }
  if (!outcome.ok) {
    log("chat_answer", { v: host.visitorId, kind: "answer", status: outcome.failure.reason, ms: Date.now() - started });
    return finishReply(host, reply, unavailableText(outcome.failure), "notice", {});
  }

  const check = checkText(outcome.text, factsFrom(facts, knownIds(plan), today));
  const status = check.ok ? "ok" : "unverified";
  log("chat_answer", { v: host.visitorId, kind: "answer", status, ms: Date.now() - started });
  return finishReply(host, reply, outcome.text, "answer", check.ok ? {} : { unverifiedNumbers: check.unmatched });
}

// The chat before the question, oldest first, without the question itself or a reply that is still streaming.
function recentChat(sql: SqlStorage, questionId: string): RecentMessage[] {
  return listChat(sql, RECENT_READ)
    .filter((m) => m.id !== questionId && m.text.trim() !== "")
    .map((m) => ({ role: m.role, text: m.text }));
}

// What changed since the last approved review, for the answer facts: the same diff, changes and decisions as the
// since-review panel. Null when no review has been approved.
function sinceReviewFacts(sql: SqlStorage, result: CalculatedResult): SinceReviewFactsInput | null {
  const baseline = latestPublished(sql);
  if (baseline === null) return null;
  const since = baseline.publishedAt ?? baseline.createdAt;
  const decisions: ReviewDecision[] = listDecisions(sql, { since })
    .slice(-SINCE_REVIEW_FACTS_LIMIT)
    .flatMap((d) => {
      const action = decisionAction(d.details);
      return action === null ? [] : [{ buildId: d.buildId, action }];
    });
  const changes = listCards(sql, { status: "applied", since, limit: SINCE_REVIEW_FACTS_LIMIT }).flatMap((c) =>
    c.changes.map(changeSummary),
  );
  return {
    reviewDate: todayUtc(since),
    diffs: baseline.result === null ? [] : diff(baseline.result, result),
    decisions,
    changes,
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Change cards
// ---------------------------------------------------------------------------------------------------------------

/** The one blank change of a card to fill in by hand. A lot date change is the most common update. */
const BLANK_CHANGE: ChangeInput = Object.freeze({ type: "lot_date" });

/**
 * Stores a new pending card with the changes and their plan checks, shows it as the pending card, and posts `lead`
 * as a "card" message naming it. Any older pending card is discarded first, so one card is pending at a time.
 */
function offerCard(
  host: ChatHost,
  plan: Plan,
  today: IsoDate,
  sourceText: string,
  changes: readonly ChangeInput[],
  manual: boolean,
  lead: string | null,
  validation: ValidationResult = validateChanges(plan, today, changes),
): CardView {
  discardPending(host.sql);
  const card: CardRecord = {
    id: crypto.randomUUID(),
    createdAt: Date.now(),
    sourceText,
    changes,
    checks: validation.checks,
    status: "pending",
  };
  insertCard(host.sql, card);
  const view = cardView(card, plan, validation, manual);
  host.patch({ pendingCard: view });
  if (lead !== null) postMessage(host, "assistant", lead, "card", { cardId: card.id });
  return view;
}

/**
 * The "What I understood" card (Requirements 7.12, 8.1 and 8.2): one plain line per change, read against the plan as
 * it is before the change (changeLine for a change that passed its checks, the change's own fields otherwise), the
 * changes as stored for the Edit form, every failed check, and Apply enabled only when there are none.
 */
export function cardView(card: CardRecord, plan: Plan, validation: ValidationResult, manual: boolean): CardView {
  const source = cut(card.sourceText);
  const lines = card.changes.map((change, i) => {
    const resolved = validation.resolved[i] ?? null;
    return resolved === null ? capitalize(changeSummary(change)) : changeLine(resolved, plan);
  });
  const checks: CheckView[] = validation.checks.map((c) => ({
    index: c.index,
    code: c.code,
    ...(c.field === undefined ? {} : { field: c.field }),
    message: c.message,
  }));
  return {
    cardId: card.id,
    createdAt: card.createdAt,
    sourceText: source.text,
    sourceTruncated: source.truncated,
    manual,
    changes: card.changes.map(toFields),
    lines,
    checks,
    applyEnabled: checks.length === 0 && card.changes.length > 0,
  };
}

// A stored change as the protocol's plain, writable object.
function toFields(change: ChangeInput): ChangeFields {
  return JSON.parse(JSON.stringify(change)) as ChangeFields;
}

// Whether the pending card on screen is `cardId` and was offered to fill in by hand.
function isManual(host: ChatHost, cardId: string): boolean {
  const pending = host.state().pendingCard;
  return pending !== null && pending.cardId === cardId && pending.manual;
}

const CardIdSchema = z.string().min(1).max(64);
const CardArgs = z.strictObject({ cardId: CardIdSchema });
const EditCardArgs = z.strictObject({
  cardId: CardIdSchema,
  changes: z.array(ChangeInputSchema).min(1).max(MAX_CHANGES),
});

// The pending card `cardId`, or the refusal to return.
function pendingCardOrRefusal(host: ChatHost, cardId: string): CardRecord | Ack {
  const card = getCard(host.sql, cardId);
  if (card === null) return refusal("UNKNOWN_CARD", "That change card is not in this plan.");
  if (card.status !== "pending") return refusal("STALE", NOT_PENDING_TEXT);
  return card;
}

function isAck(value: CardRecord | Ack): value is Ack {
  return "ok" in value;
}

/**
 * Replaces the changes of a pending card with the planner's edit (Requirements 8.4 and 8.5). The edit's shape is
 * checked with the change schema (numbers written as strings are read as numbers first), then every plan check runs
 * against the current plan. The edit is stored with its checks either way; Apply is enabled only when none failed.
 */
export async function editCard(host: ChatHost, args: unknown): Promise<Ack> {
  const parsed = EditCardArgs.safeParse(coerceNumbers(args));
  if (!parsed.success) {
    return refusal("BAD_INPUT", `Edit card takes { cardId: string, changes: 1 to ${MAX_CHANGES} changes }.`);
  }
  host.markActivity();
  if (host.state().busy !== null) return refusal("BUSY", BUSY_TEXT);
  const plan = loadPlan(host.sql);
  if (plan === null) return refusal("NO_PLAN", NO_PLAN_TEXT);
  const found = pendingCardOrRefusal(host, parsed.data.cardId);
  if (isAck(found)) return found;

  const changes: readonly ChangeInput[] = parsed.data.changes;
  const validation = validateChanges(plan, todayUtc(), changes);
  updateCard(host.sql, found.id, { changes, checks: validation.checks });
  const edited: CardRecord = { ...found, changes, checks: validation.checks };
  host.patch({ pendingCard: cardView(edited, plan, validation, isManual(host, found.id)) });
  return OK;
}

/**
 * Applies a pending card as one unit (Requirements 8.6 to 8.8 and 8.10). The changes are checked again against the
 * current plan first, since the plan may have changed since the card was made; a card that no longer passes is
 * refused with STALE and shown with its checks. The plan, the lot date history and the card's status are written in
 * one storage transaction. Then the builds that changed are listed in `lastChange`, the board is recalculated, and
 * the change is explained in the chat.
 */
export async function applyCard(host: ChatHost, args: unknown): Promise<Ack> {
  const parsed = CardArgs.safeParse(args);
  if (!parsed.success) return refusal("BAD_INPUT", "Apply card takes { cardId: string }.");
  host.markActivity();
  if (host.state().busy !== null) return refusal("BUSY", BUSY_TEXT);
  const plan = loadPlan(host.sql);
  if (plan === null) return refusal("NO_PLAN", NO_PLAN_TEXT);
  const card = pendingCardOrRefusal(host, parsed.data.cardId);
  if (isAck(card)) return card;
  if (card.checks.length > 0) return refusal("CHECKS_FAILED", "Fix the failed checks on the card before applying it.");

  const today = todayUtc();
  const validation = validateChanges(plan, today, card.changes);
  if (!validation.ok) {
    updateCard(host.sql, card.id, { checks: validation.checks });
    const shown: CardRecord = { ...card, checks: validation.checks };
    host.patch({ pendingCard: cardView(shown, plan, validation, isManual(host, card.id)) });
    return stale(validation.checks[0]?.message ?? "a plan check failed.");
  }
  const resolved = validation.resolved.filter((c): c is ResolvedChange => c !== null);

  let applied: ApplyResult;
  try {
    applied = applyChanges(plan, resolved, today);
  } catch (error) {
    if (error instanceof ChangeError) return stale(error.message);
    logError("apply_failed", { v: host.visitorId, code: errorName(error) });
    return refusal("INTERNAL", "The change could not be applied. Try again.");
  }

  const before = calculate(plan, today);
  try {
    inTransaction(host.storage, () => {
      savePlan(host.sql, applied.plan);
      addLotEvents(host.sql, applied.history, card.id);
      updateCard(host.sql, card.id, { status: "applied", checks: [] });
    });
  } catch (error) {
    logError("apply_failed", { v: host.visitorId, code: errorName(error) });
    return refusal("INTERNAL", "The change could not be applied. Try again.");
  }

  const after = calculate(applied.plan, today);
  const diffs = diff(before, after);
  host.refresh({ pendingCard: null, lastChange: { builds: buildDiffViews(diffs, applied.plan) } });
  log("card_applied", { v: host.visitorId, kind: "card" });
  try {
    await explainChange(host, { changes: resolved, planBefore: plan, plan: applied.plan, today, before, after, diffs });
  } catch (error) {
    // The change is applied and shown; only its written explanation is missing.
    logError("explain_change_failed", { v: host.visitorId, code: errorName(error) });
  }
  return OK;
}

function stale(reason: string): Ack {
  const text = reason.trim();
  const lowered = /^[A-Z][a-z]/.test(text) ? text.charAt(0).toLowerCase() + text.slice(1) : text;
  return refusal("STALE", `This change no longer matches the plan: ${lowered}`);
}

/** Marks a pending card discarded and clears it from the screen. The plan is unchanged (Requirement 8.9). */
export async function discardCard(host: ChatHost, args: unknown): Promise<Ack> {
  const parsed = CardArgs.safeParse(args);
  if (!parsed.success) return refusal("BAD_INPUT", "Discard card takes { cardId: string }.");
  host.markActivity();
  const card = pendingCardOrRefusal(host, parsed.data.cardId);
  if (isAck(card)) return card;
  updateCard(host.sql, card.id, { status: "discarded" });
  if (host.state().pendingCard?.cardId === card.id) host.patch({ pendingCard: null });
  return OK;
}

/**
 * Starts an empty card to fill in by hand, with the source text "Entered by hand" and one blank lot date change. It
 * replaces any pending card. Its plan checks name the missing fields, so Apply stays off until the edit passes them.
 */
export async function manualCard(host: ChatHost): Promise<Ack> {
  host.markActivity();
  if (host.state().busy !== null) return refusal("BUSY", BUSY_TEXT);
  const plan = loadPlan(host.sql);
  if (plan === null) return refusal("NO_PLAN", NO_PLAN_TEXT);
  offerCard(host, plan, todayUtc(), MANUAL_SOURCE_TEXT, [BLANK_CHANGE], true, null);
  return OK;
}

// ---------------------------------------------------------------------------------------------------------------
// Explanations
// ---------------------------------------------------------------------------------------------------------------

/** The call kind of each kind of explanation. */
const EXPLAIN_CALL_KIND: Readonly<Record<ExplainKind, CallKind>> = Object.freeze({
  change: "explain-change",
  options: "explain-options",
  fix: "explain-fix",
});

/** What streamExplanation needs besides the facts and the template. */
export interface ExplanationContext {
  /** Today's UTC date: the facts' as-of date, which sets the year of a date written without one. */
  readonly today: IsoDate;
  /** The ids the Fact_Checker sets aside: knownIds of the plans the facts describe. */
  readonly ids: readonly string[];
  /** More fields for the stored message's meta, such as the options key. They are never sent to the tabs. */
  readonly meta?: ChatMeta;
}

/**
 * Streams a short explanation of a calculation into the chat, written by the model from `facts` (Requirements 8.11,
 * 10.1 and 11.11):
 * 1. The reply is stored as an empty "explanation" message, before anything is awaited.
 * 2. It is its own model turn, so it takes a turn from both limiters. When either refuses, the template text is
 *    posted with one notice line, and the model is not called.
 * 3. The explanation streams to every tab. When the model is refused or fails (budget, quota, timeout or error), the
 *    template text is stored in its place, with one notice line (Requirements 16.1 and 16.2).
 * 4. Its full text is checked by the Fact_Checker. When a number or date doesn't match, the stored text becomes the
 *    template text, `meta.replaced` is set, and it is broadcast as "chat-replaced" with the replaced notice
 *    (Requirement 10.5).
 * Returns the stored reply, or null when the chat was reset while it streamed.
 */
export async function streamExplanation<K extends ExplainKind>(
  host: ChatHost,
  kind: K,
  facts: ExplainFactsByKind[K],
  templateText: string,
  context: ExplanationContext,
): Promise<ChatRecord | null> {
  const started = Date.now();
  const callKind = EXPLAIN_CALL_KIND[kind];
  const meta = context.meta ?? {};
  const reply = startReply(host, "explanation", meta);
  const done = (status: string): void =>
    log("chat_explanation", { v: host.visitorId, kind: callKind, status, ms: Date.now() - started });

  // The template text in place of the model's, then one notice line saying why.
  const fallback = (notice: string, status: string): ChatRecord | null => {
    const stored = finishReply(host, reply, templateText, "explanation", meta);
    if (stored !== null) postMessage(host, "assistant", notice, "notice");
    done(status);
    return stored;
  };

  try {
    if (!(await turnAllowed(host))) return fallback(modelUnavailableNotice("rate"), "rate");
    const outcome = await streamInto(host, callKind, context.today, explainMessages(kind, facts), reply.id);
    if (!outcome.ok) return fallback(unavailableText(outcome.failure), outcome.failure.reason);

    const check = checkText(outcome.text, factsFrom(facts, context.ids, context.today));
    if (check.ok) {
      done("ok");
      return finishReply(host, reply, outcome.text, "explanation", meta);
    }
    done("replaced");
    return finishReply(host, reply, templateText, "explanation", { ...meta, replaced: true });
  } catch (error) {
    logError("chat_explanation_failed", { v: host.visitorId, kind: callKind, code: errorName(error) });
    return finishReply(host, reply, templateText, "explanation", meta);
  }
}

/** The ids of every plan given, once each, for the Fact_Checker. */
function idsOf(...plans: readonly Plan[]): string[] {
  return [...new Set(plans.flatMap(knownIds))].sort();
}

/** What explainChange is given: the applied changes, the plans and results before and after them. */
export interface ChangeExplanationInput {
  /** The card's changes, as they were applied. */
  readonly changes: readonly ResolvedChange[];
  /** The plan before the changes. */
  readonly planBefore: Plan;
  /** The plan after the changes. */
  readonly plan: Plan;
  readonly today: IsoDate;
  /** calculate(planBefore, today). */
  readonly before: CalculatedResult;
  /** calculate(plan, today). */
  readonly after: CalculatedResult;
  /** diff(before, after). */
  readonly diffs: readonly BuildDiff[];
}

/**
 * Explains an applied change card (Requirement 8.11): changeFacts for the model, and changeExplanation as the
 * template text. For the sample email the facts say that Venlo has 40 OPT-SR8 on hand and the three Venlo builds
 * need 112.
 */
export async function explainChange(host: ChatHost, input: ChangeExplanationInput): Promise<ChatRecord | null> {
  const facts = changeFacts({
    changes: input.changes,
    planBefore: input.planBefore,
    plan: input.plan,
    before: input.before,
    after: input.after,
  });
  const template = changeExplanation(input.diffs, input.plan, input.after);
  return streamExplanation(host, "change", facts, template, {
    today: input.today,
    ids: idsOf(input.planBefore, input.plan),
  });
}

/**
 * Explains an applied fix option, for applyOption (task 9.7): fixFacts for the model, and fixExplanation as the
 * template text. `diffs` compares the results before and after the fix, `plan` is the plan after it and `result` its
 * calculated result.
 */
export async function explainFix(
  host: ChatHost,
  option: FixOption,
  diffs: readonly BuildDiff[],
  plan: Plan,
  result: CalculatedResult,
): Promise<ChatRecord | null> {
  const facts = fixFacts(option, diffs, plan, result);
  const template = fixExplanation(option, diffs, plan, result);
  return streamExplanation(host, "fix", facts, template, { today: result.asOf, ids: knownIds(plan) });
}

/** The meta field that names the option set an options explanation was written for. */
export const OPTIONS_KEY_FIELD = "optionsKey";

/**
 * The key of one option set: the build, the option ids in rank order, and a hash of the facts the explanation is
 * written from. The facts hold every option's effects and dates, so the key changes whenever the plan changes the
 * options or what they do, and stays the same while they don't.
 */
export function optionsKey(result: FixOptionsResult, facts: OptionsFacts): string {
  return `${result.buildId}|${result.options.map((o) => o.id).join(",")}|${fnv1a(JSON.stringify(facts))}`;
}

// The 32-bit FNV-1a hash of a string's UTF-16 code units, as 8 hex digits.
function fnv1a(text: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

// Whether the recent chat has an options explanation for this option set.
function optionsExplained(sql: SqlStorage, key: string): boolean {
  return listChat(sql, CHAT_HISTORY).some((m) => m.kind === "explanation" && m.meta[OPTIONS_KEY_FIELD] === key);
}

/**
 * Explains a build's fix options in the chat, once per option set (Requirement 11.11): optionsFacts for the model,
 * and optionsExplanation as the template text. selectBuild calls it after showing the build.
 *
 * Returns null, with no model call, when there is nothing to explain: no plan, a build that isn't Short or has no
 * option (the options panel already says why no fix was found), or an option set whose explanation is already in
 * the last 100 chat messages. Otherwise it returns the explanation's promise. The explanation's message, with the
 * set's key in its meta, is stored before this function returns, so selecting the same build again, even while the
 * first explanation still streams, makes no second call. A reset clears the chat and so the keys with it.
 */
export function explainOptionsOnce(host: ChatHost, buildId: string): Promise<ChatRecord | null> | null {
  const plan = loadPlan(host.sql);
  if (plan === null) return null;
  const today = todayUtc();
  const result = fixOptions(plan, today, buildId);
  if (result.options.length === 0) return null;
  const facts = optionsFacts(result, plan);
  const key = optionsKey(result, facts);
  if (optionsExplained(host.sql, key)) return null;
  return streamExplanation(host, "options", facts, optionsExplanation(result, plan), {
    today,
    ids: knownIds(plan),
    meta: { [OPTIONS_KEY_FIELD]: key },
  });
}
