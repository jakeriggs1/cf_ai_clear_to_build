// The stub ModelRunner: a deterministic stand-in for Workers AI, used when env.AI_STUB is "1" (the workers tests and
// the offline local demo). It is never used in production.
//
// It works out the call kind from the system message, which is always one of the prompts in ./prompts, and answers
// the way the real model is asked to:
// - route (JSON mode): the sample email (it names PO-4471) gives its lot split, 72 and 48 on the two later dates the
//   email gives; a note that PO-4480 arrives on a date gives that lot date change; a message ending in "?" is a
//   question whose lookup lists the catalog ids and names it mentions; anything else is "other".
// - answer, explanations and the review draft: short lines built only from the FACTS block in the prompt (the change
//   lines, each build's status and days late, and the asks), so the text passes the Fact_Checker. An answer covers
//   what the question looked up, or what changed since the last review when it looked nothing up; the options
//   explanation says what each option does and where each build would end up. A stream sends a
//   few events with `p` padding, then a usage event and `data: [DONE]`. Its first event is sent twice, as a repeated
//   raw line, to exercise the client's duplicate filter.
//
// Every answer carries plausible token usage: about 4 characters a token.
//
// A script lets a test queue exact replies or errors for each call kind. Queued replies are used first, in order;
// when a kind's queue is empty, the default answer above is used. Every call is recorded in `calls`.

import { addDays, daysBetween, isIsoDate } from "../engine/dates";
import type { IsoDate } from "../engine/dates";
import { listText } from "../text/format";
import { REVIEW_ASKS_LABEL, REVIEW_CHANGED_LABEL } from "../text/templates";
import { workersAiRunner } from "./client";
import type { ModelRunner } from "./client";
import {
  ANSWER_SYSTEM,
  EXPLAIN_KIND_LINES,
  EXPLAIN_SYSTEM,
  fill,
  REVIEW_SYSTEM,
  ROUTE_SYSTEM,
} from "./prompts";
import type { CallKind, ExplainKind } from "./prompts";

// ---------------------------------------------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------------------------------------------

/** Token usage as Workers AI reports it. */
export interface StubUsage {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens?: number;
}

/**
 * One scripted reply.
 * - `response`: the answer's `response` (a string or an object). A stream call gets it as a few events. `usage`
 *   defaults to a plausible count; `null` sends none.
 * - `sse`: a stream call gets exactly these pieces of text, each as one chunk of bytes. With `end: "stall"` the
 *   stream stays open after them and sends nothing more.
 * - `throw`: the call fails with this error message. "quota", "capacity" and "json" stand for the Workers AI errors
 *   in STUB_ERRORS.
 * - `hang`: the call never answers. It rejects only when the client aborts it.
 */
export type StubReply =
  | { response: unknown; usage?: StubUsage | null }
  | { sse: readonly string[]; end?: "close" | "stall" }
  | { throw: string }
  | { hang: true };

/** Replies to use first, by call kind. */
export type StubScript = Partial<Record<CallKind, readonly StubReply[]>>;

/** One call the stub received. `kind` is null when the system message is not one of the App's prompts. */
export interface StubCall {
  model: string;
  kind: CallKind | null;
  inputs: Record<string, unknown>;
  stream: boolean;
}

export interface StubRunner extends ModelRunner {
  /** Every call so far, oldest first. */
  readonly calls: readonly StubCall[];
}

/** The Workers AI errors a script can name. https://developers.cloudflare.com/workers-ai/platform/errors/ */
export const STUB_ERRORS: Readonly<Record<"quota" | "capacity" | "json", string>> = Object.freeze({
  quota: "3036: You have used up your daily free allocation of 10,000 neurons.",
  capacity: "3040: Capacity temporarily exceeded, please try again.",
  json: "JSON Mode couldn't be met",
});

// ---------------------------------------------------------------------------------------------------------------
// The runner
// ---------------------------------------------------------------------------------------------------------------

/** The stub when env.AI_STUB is "1", otherwise env.AI. */
export function runnerFor(env: { AI: Ai; AI_STUB?: string }): ModelRunner {
  return env.AI_STUB === "1" ? createStubRunner() : workersAiRunner(env.AI);
}

/** A deterministic ModelRunner. The script's arrays are copied, so the caller's script is never changed. */
export function createStubRunner(script: StubScript = {}): StubRunner {
  const queues = new Map<CallKind, StubReply[]>();
  for (const [kind, replies] of Object.entries(script) as [CallKind, readonly StubReply[] | undefined][]) {
    if (replies !== undefined) queues.set(kind, [...replies]);
  }
  const calls: StubCall[] = [];

  return {
    calls,
    async run(model, inputs, options) {
      const messages = readMessages(inputs.messages);
      const kind = callKind(messages);
      const stream = inputs.stream === true;
      calls.push({ model, kind, inputs: structuredClone(inputs), stream });

      const reply = (kind === null ? undefined : queues.get(kind)?.shift()) ?? defaultReply(kind, messages, inputs);
      const promptTokens = tokens(messages.reduce((n, m) => n + m.content.length, 0));

      if ("throw" in reply) {
        const known = (STUB_ERRORS as Record<string, string>)[reply.throw];
        const err = new Error(known ?? reply.throw);
        err.name = "InferenceUpstreamError";
        throw err;
      }
      if ("hang" in reply) return hang(options?.signal);
      if ("sse" in reply) {
        if (!stream) throw new Error("The stub was given a stream reply for a call that does not stream");
        return byteStream(reply.sse, reply.end === "stall");
      }

      const text = typeof reply.response === "string" ? reply.response : (JSON.stringify(reply.response) ?? "");
      const completionTokens = tokens(text.length);
      const usage: StubUsage | null =
        reply.usage === undefined
          ? {
              prompt_tokens: promptTokens,
              completion_tokens: completionTokens,
              total_tokens: promptTokens + completionTokens,
            }
          : reply.usage;
      if (stream) return byteStream(sseEvents(text, usage, isDefault(reply)), false);
      return usage === null ? { response: reply.response } : { response: reply.response, usage };
    },
  };
}

// The default replies are marked, so only they repeat their first stream event.
const DEFAULT = Symbol("default reply");

function isDefault(reply: StubReply): boolean {
  return (reply as { [DEFAULT]?: true })[DEFAULT] === true;
}

function tokens(chars: number): number {
  return Math.max(1, Math.ceil(chars / 4));
}

// ---------------------------------------------------------------------------------------------------------------
// The call kind
// ---------------------------------------------------------------------------------------------------------------

interface Message {
  role: string;
  content: string;
}

function readMessages(value: unknown): Message[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((m) =>
    m !== null && typeof m === "object" && typeof m.role === "string" && typeof m.content === "string"
      ? [{ role: m.role, content: m.content }]
      : [],
  );
}

const EXPLAIN_KINDS: readonly (readonly [ExplainKind, CallKind])[] = [
  ["change", "explain-change"],
  ["options", "explain-options"],
  ["fix", "explain-fix"],
];

const SYSTEM_KINDS: ReadonlyMap<string, CallKind> = new Map<string, CallKind>([
  [ROUTE_SYSTEM, "route"],
  [ANSWER_SYSTEM, "answer"],
  ...EXPLAIN_KINDS.map(
    ([k, kind]) => [fill(EXPLAIN_SYSTEM, { kindLine: EXPLAIN_KIND_LINES[k] }), kind] as [string, CallKind],
  ),
  [fill(REVIEW_SYSTEM, { changedLabel: REVIEW_CHANGED_LABEL, asksLabel: REVIEW_ASKS_LABEL }), "review-draft"],
]);

function callKind(messages: readonly Message[]): CallKind | null {
  const system = messages.find((m) => m.role === "system")?.content;
  return system === undefined ? null : (SYSTEM_KINDS.get(system) ?? null);
}

// ---------------------------------------------------------------------------------------------------------------
// Default replies
// ---------------------------------------------------------------------------------------------------------------

function defaultReply(kind: CallKind | null, messages: readonly Message[], inputs: Record<string, unknown>): StubReply {
  let response: unknown;
  if (kind === "route") response = routeReply(messages.find((m) => m.role === "user")?.content ?? "");
  else if (kind === null) response = inputs.response_format === undefined ? "I can only read plan messages." : { kind: "other" };
  else response = textReply(kind, messages);
  return { response, [DEFAULT]: true } as StubReply;
}

// The routing answer for the user message built by routeMessages.
function routeReply(user: string): unknown {
  const today = /\((\d{4}-\d{2}-\d{2})\)/.exec(user)?.[1];
  if (today === undefined || !isIsoDate(today)) return { kind: "other" };
  const text = messageText(user);
  const dates = datesIn(text, today);

  if (/\bPO-4471\b/i.test(text)) {
    const [first, second] = dates.length >= 2 ? dates.slice(-2) : [addDays(today, 16), addDays(today, 30)];
    return {
      kind: "update",
      changes: [
        {
          type: "lot_split",
          lot: { po: "PO-4471", part: "OPT-SR8", partner: "VNL" },
          splits: [
            { qty: 72, date: first },
            { qty: 48, date: second },
          ],
        },
      ],
    };
  }
  if (/\bPO-4480\b/i.test(text) && /\barriv/i.test(text)) {
    return {
      kind: "update",
      changes: [{ type: "lot_date", lot: { po: "PO-4480" }, new_date: dates.at(-1) ?? addDays(today, 34) }],
    };
  }
  if (text.trim().endsWith("?")) return { kind: "question", lookup: lookupIn(text, catalogIn(user)) };
  return { kind: "other" };
}

// The planner's message: the text between the last "<<<" line and the ">>>" line after it.
function messageText(user: string): string {
  const start = user.lastIndexOf("<<<\n");
  if (start < 0) return "";
  const end = user.indexOf("\n>>>", start + 4);
  return user.slice(start + 4, end < 0 ? undefined : end);
}

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

// Dates written as a month name and a day ("Dec 25", "December 25"), in text order. The year is the one that puts
// the date nearest today.
function datesIn(text: string, today: IsoDate): IsoDate[] {
  const out: IsoDate[] = [];
  const year = Number(today.slice(0, 4));
  for (const m of text.matchAll(/\b(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\.?\s+(\d{1,2})\b/gi)) {
    const month = MONTHS.indexOf(m[1].toLowerCase()) + 1;
    const day = Number(m[2]);
    const candidates = [year - 1, year, year + 1]
      .map((y) => `${String(y).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`)
      .filter(isIsoDate);
    if (candidates.length === 0) continue;
    candidates.sort((a, b) => Math.abs(daysBetween(today, a)) - Math.abs(daysBetween(today, b)));
    out.push(candidates[0]);
  }
  return out;
}

interface Catalog {
  suppliers: { id: string; name: string }[];
  parts: string[];
  lots: { id: string; po: string }[];
  builds: { id: string; site: string }[];
}

// The plan catalog in the routing prompt: one "a | b | c" row per line under each list's header.
function catalogIn(user: string): Catalog {
  const catalog: Catalog = { suppliers: [], parts: [], lots: [], builds: [] };
  let section: keyof Catalog | null = null;
  for (const line of user.split("\n")) {
    if (line.startsWith("Message (")) break;
    if (line.startsWith("Partners (")) section = null;
    else if (line.startsWith("Suppliers (")) section = "suppliers";
    else if (line.startsWith("Parts (")) section = "parts";
    else if (line.startsWith("Open lots (")) section = "lots";
    else if (line.startsWith("Builds (")) section = "builds";
    else if (section !== null && line.includes(" | ")) {
      const cols = line.split(" | ").map((c) => c.trim());
      if (section === "suppliers") catalog.suppliers.push({ id: cols[0], name: cols[1] ?? "" });
      else if (section === "parts") catalog.parts.push(cols[0]);
      else if (section === "lots") catalog.lots.push({ id: cols[0], po: cols[1] ?? cols[0] });
      else catalog.builds.push({ id: cols[0], site: cols[5] ?? "" });
    }
  }
  return catalog;
}

// The catalog ids a question mentions. A build matches by its id or its site, a supplier by its id, its name or the
// first word of its name, and a PO by its number or a lot id.
function lookupIn(text: string, c: Catalog): { builds: string[]; suppliers: string[]; parts: string[]; pos: string[] } {
  const has = (word: string): boolean =>
    word !== "" && new RegExp(`(^|[^A-Za-z0-9])${escapeRegex(word)}($|[^A-Za-z0-9])`, "i").test(text);
  const unique = (ids: string[], max: number): string[] => [...new Set(ids)].slice(0, max);
  return {
    builds: unique(c.builds.filter((b) => has(b.id) || has(b.site)).map((b) => b.id), 8),
    suppliers: unique(
      c.suppliers.filter((s) => has(s.id) || has(s.name) || has(s.name.split(" ")[0] ?? "")).map((s) => s.id),
      5,
    ),
    parts: unique(c.parts.filter(has), 8),
    pos: unique(c.lots.filter((l) => has(l.po) || has(l.id)).map((l) => l.po), 8),
  };
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// Text written only from the FACTS block, in the form each prompt asks for.
function textReply(kind: CallKind, messages: readonly Message[]): string {
  const facts = factsIn(messages);
  if (kind === "answer") return answerReply(facts);
  if (kind === "explain-options") return optionsReply(facts);
  const { changes, builds, asks } = factLines(facts);
  if (kind === "review-draft") {
    const decided = isRec(facts) ? recs(facts.decisions).flatMap(decisionLine) : [];
    const changed = [...changes, ...builds.slice(0, 5), ...decided.slice(0, 2)];
    return [
      REVIEW_CHANGED_LABEL,
      ...(changed.length > 0 ? changed : ["Nothing changed since the last review."]).map((l) => `- ${l}`),
      REVIEW_ASKS_LABEL,
      ...(asks.length > 0 ? asks.slice(0, 5) : ["No asks this week."]).map((l) => `- ${l}`),
    ].join("\n");
  }
  const lines = [...changes, ...builds].slice(0, 4);
  if (lines.length === 0) return NO_ANSWER;
  return [CALC_LEAD, ...lines.map((l) => `- ${l}`)].join("\n");
}

const NO_ANSWER = "The plan facts do not answer that.";
const ANSWER_LEAD = "Here is what the plan shows.";
const CALC_LEAD = "Here is what the calculation shows.";

// A decision of the review facts as a line of the draft's changes.
function decisionLine(d: Rec): string[] {
  if (typeof d.build !== "string") return [];
  if (d.decision === "ship") {
    return [`Decision: ship ${String(d.qty)} ${String(d.part)} from ${String(d.from)} to ${String(d.to)} for ${d.build}.`];
  }
  if (d.decision === "first in line") {
    return [`Decision: ${d.build} goes first in line for ${String(d.part)} at ${String(d.partner)}.`];
  }
  return [];
}

function recs(value: unknown): Rec[] {
  return Array.isArray(value) ? value.filter(isRec) : [];
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
}

function lateText(daysLate: unknown): string {
  return typeof daysLate === "number" && daysLate > 0 ? `, ${daysLate} ${daysLate === 1 ? "day" : "days"} late` : "";
}

// "VNL-2071 is Short, 1 day late, held up by OPT-SR8." from a board row of the answer facts.
function headlineLine(row: Rec): string | null {
  if (typeof row.build !== "string" || typeof row.status !== "string") return null;
  const held = row.status !== "Clear" && typeof row.gatingPart === "string" && row.gatingPart !== "";
  return `${row.build} is ${row.status}${lateText(row.daysLate)}${held ? `, held up by ${row.gatingPart}` : ""}.`;
}

/**
 * An answer from the parts of the facts the question looked up: each looked-up build's board row, and the builds a
 * looked-up supplier, part or order touches. A question that looks nothing up gets what changed since the last
 * review. The first board rows are the answer only when the facts hold neither.
 */
function answerReply(facts: unknown): string {
  if (!isRec(facts)) return NO_ANSWER;
  const board = recs(facts.board);
  const lines: string[] = [];
  const add = (line: string | null): void => {
    if (line !== null && !lines.includes(line)) lines.push(line);
  };

  for (const b of recs(facts.builds)) {
    const row = board.find((r) => r.build === b.build);
    add(row === undefined ? null : headlineLine(row));
  }
  for (const s of recs(facts.suppliers)) {
    if (typeof s.name !== "string") continue;
    const using = strings(s.buildsUsingParts);
    const held = strings(s.buildsHeldUp);
    if (using.length > 0) add(`Builds that use parts from ${s.name}: ${listText(using)}.`);
    if (held.length > 0) add(`Held up by ${s.name}'s parts: ${listText(held)}.`);
  }
  for (const p of recs(facts.parts)) {
    const needing = recs(p.partners).flatMap((x) => recs(x.builds).flatMap((b) => strings([b.build])));
    if (typeof p.part === "string" && needing.length > 0) add(`Builds that need ${p.part}: ${listText(needing)}.`);
  }
  for (const o of recs(facts.orders)) {
    const covers = strings(o.covers);
    if (typeof o.po === "string" && covers.length > 0) add(`${o.po} covers ${listText(covers)}.`);
  }

  if (lines.length === 0 && isRec(facts.sinceReview)) {
    for (const b of recs(facts.sinceReview.builds)) {
      const before = isRec(b.before) ? b.before.status : undefined;
      const after = isRec(b.after) ? b.after.status : undefined;
      if (typeof b.build !== "string" || typeof after !== "string") continue;
      add(typeof before === "string" ? `${b.build} went from ${before} to ${after}.` : `${b.build} is ${after}.`);
    }
    for (const change of strings(facts.sinceReview.changes)) add(`Applied: ${change}`);
    if (lines.length === 0) add("Nothing has changed since the last review.");
  }
  if (lines.length === 0) for (const row of board.slice(0, 4)) add(headlineLine(row));
  if (lines.length === 0) return NO_ANSWER;
  return [ANSWER_LEAD, ...lines.slice(0, 5).map((l) => `- ${l}`)].join("\n");
}

/** The fix options in rank order: what each one does, and where each build it touches ends up. */
function optionsReply(facts: unknown): string {
  if (!isRec(facts)) return NO_ANSWER;
  const build = typeof facts.build === "string" ? facts.build : "";
  const lines: string[] = [];
  for (const o of recs(facts.options).slice(0, 4)) {
    let what: string;
    if (o.type === "transfer") what = `ships ${String(o.qty)} ${String(o.part)} from ${String(o.from)} to ${String(o.to)}`;
    else if (o.type === "first in line") what = `puts ${build} first in line for ${String(o.part)} at ${String(o.partner)}`;
    else continue;
    const effects = recs(o.effects).flatMap((e) =>
      typeof e.build === "string" && typeof e.afterStatus === "string"
        ? [`${e.build} would be ${e.afterStatus}${lateText(e.afterDaysLate)}`]
        : [],
    );
    lines.push(`Option ${String(o.rank)} ${what}${effects.length > 0 ? `: ${effects.join("; ")}` : ""}.`);
  }
  if (lines.length === 0) {
    return typeof facts.noFixReason === "string" ? `No fix found: ${facts.noFixReason}.` : NO_ANSWER;
  }
  return [CALC_LEAD, ...lines.map((l) => `- ${l}`)].join("\n");
}

// The facts object: the JSON line after "FACTS:" in the user message.
function factsIn(messages: readonly Message[]): unknown {
  for (const m of messages) {
    if (m.role !== "user" || !m.content.startsWith("FACTS:\n")) continue;
    try {
      return JSON.parse(m.content.slice("FACTS:\n".length).split("\n")[0]);
    } catch {
      return null;
    }
  }
  return null;
}

type Rec = Record<string, unknown>;

function isRec(value: unknown): value is Rec {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

// Lines that use only values from the facts: the change lines as written, each build's status and days late, and
// each ask. Each list keeps its first occurrences in document order.
function factLines(facts: unknown): { changes: string[]; builds: string[]; asks: string[] } {
  const changes = isRec(facts) && Array.isArray(facts.changes) ? facts.changes.filter((c) => typeof c === "string") : [];
  const builds = new Set<string>();
  const asks: string[] = [];
  const seen = new Set<object>();

  const walk = (value: unknown): void => {
    if (value === null || typeof value !== "object" || seen.has(value)) return;
    seen.add(value);
    if (Array.isArray(value)) {
      for (const item of value) walk(item);
      return;
    }
    const v = value as Rec;
    if (typeof v.build === "string" && builds.size < 5) {
      const head = isRec(v.after) ? v.after : v;
      const status = head.status ?? v.afterStatus;
      const late = head.daysLate ?? v.afterDaysLate;
      if (typeof status === "string") {
        const days = typeof late === "number" && late > 0 ? `, ${late} ${late === 1 ? "day" : "days"} late` : "";
        builds.add(`${v.build} is ${status}${days}.`);
      }
    }
    if (v.ask === "confirm dates" && typeof v.supplier === "string" && typeof v.po === "string") {
      asks.push(`Ask ${v.supplier} to confirm the dates on ${v.po}.`);
    } else if (v.ask === "ship" && typeof v.qty === "number" && typeof v.part === "string") {
      asks.push(`Ask ${String(v.from)} to ship ${v.qty} ${v.part} to ${String(v.to)}.`);
    }
    for (const item of Object.values(v)) walk(item);
  };

  walk(facts);
  return { changes, builds: [...builds], asks };
}

// ---------------------------------------------------------------------------------------------------------------
// Streams
// ---------------------------------------------------------------------------------------------------------------

// The text as server-sent events of about three words each, with padding, then the usage event and [DONE].
function sseEvents(text: string, usage: StubUsage | null, repeatFirst: boolean): string[] {
  const words = text.match(/\s*\S+\s*/g) ?? [];
  const pieces: string[] = [];
  for (let i = 0; i < words.length; i += 3) pieces.push(words.slice(i, i + 3).join(""));
  const events = pieces.map((response, i) => `data: ${JSON.stringify({ response, p: padding(i) })}\n\n`);
  if (repeatFirst && events.length > 0) events.splice(1, 0, events[0]);
  if (usage !== null) events.push(`data: ${JSON.stringify({ response: "", usage })}\n\n`);
  events.push("data: [DONE]\n\n");
  return events;
}

// A different length for each event, so no two events in a row are the same line by chance.
function padding(i: number): string {
  return "abcdefghijklmnopqrstuvwxyz0123456789".slice(0, 1 + (i % 36));
}

function byteStream(pieces: readonly string[], stall: boolean): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const piece of pieces) controller.enqueue(encoder.encode(piece));
      if (!stall) controller.close();
    },
  });
}

function hang(signal: AbortSignal | undefined): Promise<never> {
  return new Promise<never>((_resolve, reject) => {
    const abort = (): void => {
      const err = new Error("The operation was aborted");
      err.name = "AbortError";
      reject(err);
    };
    if (signal?.aborted === true) abort();
    else signal?.addEventListener("abort", abort, { once: true });
  });
}
