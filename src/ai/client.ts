// The AI_Client: every call the App makes to Workers AI goes through here (Requirements 16.4, 17.7, 18.1 and 22.1).
//
// What each call does, in order:
// 1. Budget. It reserves a worst-case estimate of the call's Neurons from the ledger: the characters of the messages
//    (and, in JSON mode, of the schema) at 3.5 characters a token, plus `max_tokens` of output, at the model's
//    published prices (src/budget/ledger.ts). If the ledger refuses, the call returns reason "budget" and the model is
//    never called.
// 2. The call. It sends the messages with `max_tokens` and `temperature` from MODEL_PARAMS for the call kind, so
//    every call sets `max_tokens`, under a timeout: 25 s for a JSON call, 45 s for a plain text call, and for a
//    stream 10 s to the first token and 45 s in total. A timeout aborts the request through the `signal` option,
//    which env.AI.run accepts (AiOptions in worker-configuration.d.ts).
// 3. Settle. It settles the reservation with the Neurons of the token usage the model reported, or with the estimate
//    when it reported none. A call that failed or timed out after reaching the model settles with the estimate,
//    because what was charged can't be known. A call that Workers AI refused (the daily allocation used up, or out of
//    capacity) settles with 0, which releases the reservation.
// 4. Record. It returns a UsageRecord with the token counts, Neurons and time taken, and no text, and logs one
//    "ai_call" line with the same numbers. Error messages are never returned or logged; only a short code is.
//
// What the Workers AI docs say, and how this file follows them:
// - JSON mode is `response_format: { type: "json_schema", json_schema }`. `response` comes back as an object, or as
//   a string of JSON, and both are read. JSON mode doesn't stream, and a model that can't meet the schema returns
//   the error "JSON Mode couldn't be met", which is reported as an invalid answer so the caller can retry once.
//   https://developers.cloudflare.com/workers-ai/features/json-mode/
// - A stream is server-sent events: `data: {"response":"...","p":"..."}` lines, ending with `data: [DONE]`. The `p`
//   field is random padding against a token-length side channel, so two identical raw lines in a row are a repeated
//   event, and the second is dropped. The usage chunk near the end carries `usage`. A piece that is only digits comes
//   as a JSON number in `response`, with the string in `choices[0].delta.content`; pieceOf reads both.
//   https://blog.cloudflare.com/workers-ai-streaming/
//   https://blog.cloudflare.com/ai-side-channel-attack-mitigated/
//   https://developers.cloudflare.com/workers-ai/changelog/ (2026-02-17, "the usage chunk")
// - The daily free allocation used up is error 3036, HTTP 429. Free accounts have also reported code 4006 with the
//   same "daily free allocation" text, so both codes and the text count. Error 3040, out of capacity, is also HTTP
//   429 but is not the daily allocation.
//   https://developers.cloudflare.com/workers-ai/platform/errors/

import { estimateInputTokens, neuronsFor, resetsAt } from "../budget/ledger";
import { isIsoDate } from "../engine/dates";
import type { IsoDate } from "../engine/dates";
import type { LogFields } from "../shared/log";
import { MODEL_PARAMS } from "./prompts";
import type { CallKind, ModelParams, Msg } from "./prompts";

// ---------------------------------------------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------------------------------------------

/** What the client needs from Workers AI: env.AI in production (see workersAiRunner), a stub in tests. */
export interface ModelRunner {
  run(model: string, inputs: Record<string, unknown>, options?: { signal?: AbortSignal }): Promise<unknown>;
}

/** The daily Neuron budget the call is charged to: in the App, the visitor's ledger and the global one together. */
export interface Ledger {
  /** Reserves `estimate` Neurons. Refuses when the budget would be exceeded, with the date the totals start again. */
  reserve(estimate: number): Promise<{ ok: true; id: string } | { ok: false; reason: "budget"; resetsAt: IsoDate }>;
  /** Releases the reservation `id` and commits `actualNeurons`. Called once for each reservation. */
  settle(id: string, actualNeurons: number): Promise<void>;
}

export interface AiCallOptions {
  /** The kind of call. It sets `max_tokens` and `temperature` (MODEL_PARAMS). */
  kind: CallKind;
  ledger: Ledger;
  /** Today's UTC date, for the date a used-up daily allocation comes back. */
  today: IsoDate;
  /** The model id. The Worker passes env.MODEL_ID; the default is DEFAULT_MODEL_ID. */
  model?: string;
  /** The whole call's timeout in milliseconds. Defaults: JSON_TIMEOUT_MS, TEXT_TIMEOUT_MS, STREAM_TIMEOUT_MS. */
  timeoutMs?: number;
  /** A stream's timeout to its first token, in milliseconds. Default STREAM_FIRST_TOKEN_MS. */
  firstTokenMs?: number;
  /** Writes one log line, such as src/shared/log.ts's `log`, which keeps only allowlisted fields. */
  log?: (evt: string, fields: LogFields) => void;
}

/** What one model call used. It holds no text. */
export interface UsageRecord {
  kind: CallKind;
  promptTokens: number;
  completionTokens: number;
  neurons: number;
  /** From the start of the request to its end, in milliseconds. */
  ms: number;
  /** True when the model reported no usage and the numbers are the up-front estimate. */
  estimated: boolean;
}

/** Why a call gave no result. "budget" is a refusal by the ledger; the model was not called. */
export type AiFailureReason = "budget" | "quota" | "timeout" | "error";

export type AiFailure = {
  ok: false;
  reason: AiFailureReason;
  /** For "budget" and "quota": the date model calls can start again, at 00:00 UTC. */
  resetsAt?: IsoDate;
  /** Present whenever the model was called. */
  usage?: UsageRecord;
};

export type AiResult<T> = { ok: true; value: T; usage: UsageRecord } | AiFailure;

/** A JSON answer that failed `parse`, with the errors and the raw answer for the one retry (Requirement 7.11). */
export type AiInvalid = { ok: false; reason: "invalid"; errors: string[]; raw: string; usage: UsageRecord };

export type AiJsonResult<T> = AiResult<T> | AiInvalid;

/** What `parse` returns for a JSON answer. */
export type ParseResult<T> = { ok: true; value: T } | { ok: false; errors: readonly string[] };

// ---------------------------------------------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------------------------------------------

/** Llama 3.3 70B Instruct on Workers AI, as in the model catalog. */
export const DEFAULT_MODEL_ID = "@cf/meta/llama-3.3-70b-instruct-fp8-fast";

export const JSON_TIMEOUT_MS = 25_000;
/** The non-streamed text call (the review draft) writes the longest text, so it gets a stream's total time. */
export const TEXT_TIMEOUT_MS = 45_000;
export const STREAM_FIRST_TOKEN_MS = 10_000;
export const STREAM_TIMEOUT_MS = 45_000;

/** The Workers AI codes for a used-up daily free allocation: 3036 in the docs, 4006 as reported by Free accounts. */
const DAILY_ALLOCATION_CODES: ReadonlySet<string> = new Set(["3036", "4006"]);
/** Out of capacity: refused before the model ran, and not the daily allocation. */
const CAPACITY_CODE = "3040";

/** env.AI as a ModelRunner. A model id held in a string uses the binding's overload for any model name. */
export function workersAiRunner(ai: Ai): ModelRunner {
  return { run: (model, inputs, options) => ai.run(model, inputs, options) };
}

// ---------------------------------------------------------------------------------------------------------------
// The three kinds of call
// ---------------------------------------------------------------------------------------------------------------

/**
 * A JSON-mode call (not streamed). The answer's `response`, an object or a string of JSON, goes through `parse`,
 * such as parseRouteOutput from ./schemas. A failed parse, or a model that couldn't meet the schema, returns reason
 * "invalid" with the errors and the raw answer.
 */
export async function runJson<T>(
  runner: ModelRunner,
  opts: AiCallOptions,
  messages: readonly Msg[],
  jsonSchema: object,
  parse: (raw: unknown) => ParseResult<T>,
): Promise<AiJsonResult<T>> {
  const call = prepare(opts, messages, JSON.stringify(jsonSchema).length);
  call.inputs.response_format = { type: "json_schema", json_schema: jsonSchema };
  return runOnce(runner, opts, call, opts.timeoutMs ?? JSON_TIMEOUT_MS, (response) => {
    const parsed = parse(response);
    if (parsed.ok) return { ok: true, value: parsed.value };
    return { ok: false, errors: [...parsed.errors], raw: rawText(response) };
  });
}

/** A plain text call that is not streamed, such as the review draft. An empty answer is reason "error". */
export async function runText(
  runner: ModelRunner,
  opts: AiCallOptions,
  messages: readonly Msg[],
): Promise<AiResult<string>> {
  const call = prepare(opts, messages, 0);
  const result = await runOnce(runner, opts, call, opts.timeoutMs ?? TEXT_TIMEOUT_MS, (response) => {
    const text = typeof response === "string" ? response : "";
    return text.trim() === "" ? { ok: false, empty: true } : { ok: true, value: text };
  });
  // runText never parses JSON, so it can't be "invalid"; a model error naming JSON mode is an error here.
  if (!result.ok && result.reason === "invalid") return { ok: false, reason: "error", usage: result.usage };
  return result;
}

/**
 * A streamed text call. `onDelta` gets each piece of text as it arrives; the result holds the full text. A stream
 * that ends with no text is reason "error". A timeout after some pieces were sent is still reason "timeout".
 */
export async function runStream(
  runner: ModelRunner,
  opts: AiCallOptions,
  messages: readonly Msg[],
  onDelta: (text: string) => void,
): Promise<AiResult<string>> {
  const call = prepare(opts, messages, 0);
  call.inputs.stream = true;

  const reservation = await reserve(opts, call);
  if (!reservation.ok) return reservation.failure;

  const timer = deadline();
  timer.after(opts.timeoutMs ?? STREAM_TIMEOUT_MS);
  const clearFirstToken = timer.after(opts.firstTokenMs ?? STREAM_FIRST_TOKEN_MS);
  const started = Date.now();
  const parser = sseParser((piece) => {
    clearFirstToken();
    onDelta(piece);
  });
  let reader: ReadableStreamDefaultReader<unknown> | null = null;

  try {
    const raw = await timer.race(invoke(runner, call, timer.signal));
    if (isReadableStream(raw)) {
      reader = raw.getReader();
      while (!parser.done) {
        const chunk = await timer.race(reader.read());
        if (chunk.done) break;
        parser.push(chunk.value);
      }
      parser.end();
    } else {
      // A runner that answered without streaming: one piece with all the text.
      const { response, usage } = readOutput(raw);
      parser.whole(typeof response === "string" ? response : "", usage);
    }
  } catch (err) {
    if (reader !== null) cancel(reader);
    const ms = Date.now() - started;
    if (timer.timedOut) return fail(opts, reservation.id, call, "timeout", "timeout", parser.usage, true, ms);
    const { reason, code, charged } = classify(err);
    return fail(opts, reservation.id, call, reason === "invalid" ? "error" : reason, code, parser.usage, charged, ms);
  } finally {
    timer.clear();
  }

  if (reader !== null) cancel(reader);
  const ms = Date.now() - started;
  if (parser.text.trim() === "") return fail(opts, reservation.id, call, "error", "empty", parser.usage, true, ms);
  const usage = await settle(opts, reservation.id, call, parser.usage, true, ms, "ok");
  return { ok: true, value: parser.text, usage };
}

// ---------------------------------------------------------------------------------------------------------------
// One non-streamed call
// ---------------------------------------------------------------------------------------------------------------

interface PreparedCall {
  kind: CallKind;
  model: string;
  params: ModelParams;
  inputs: Record<string, unknown>;
  /** The input tokens assumed before the model reports its usage. */
  promptEstimate: number;
  /** The worst-case Neurons: the estimated input plus `max_tokens` of output. */
  estimate: number;
}

function prepare(opts: AiCallOptions, messages: readonly Msg[], extraChars: number): PreparedCall {
  if (!isIsoDate(opts.today)) throw new Error("AiCallOptions.today must be a real YYYY-MM-DD date");
  const params = MODEL_PARAMS[opts.kind];
  if (params === undefined) throw new Error("Unknown call kind");
  let chars = extraChars;
  for (const m of messages) chars += m.content.length;
  const promptEstimate = estimateInputTokens(chars);
  return {
    kind: opts.kind,
    model: opts.model !== undefined && opts.model !== "" ? opts.model : DEFAULT_MODEL_ID,
    params,
    inputs: {
      messages: messages.map((m) => ({ role: m.role, content: m.content })),
      max_tokens: params.max_tokens,
      temperature: params.temperature,
    },
    promptEstimate,
    estimate: neuronsFor(promptEstimate, params.max_tokens),
  };
}

type Interpreted<T> = { ok: true; value: T } | { ok: false; errors: string[]; raw: string } | { ok: false; empty: true };

async function runOnce<T>(
  runner: ModelRunner,
  opts: AiCallOptions,
  call: PreparedCall,
  timeoutMs: number,
  interpret: (response: unknown) => Interpreted<T>,
): Promise<AiJsonResult<T>> {
  const reservation = await reserve(opts, call);
  if (!reservation.ok) return reservation.failure;

  const timer = deadline();
  timer.after(timeoutMs);
  const started = Date.now();
  let output: { response: unknown; usage: TokenUsage | null };
  try {
    output = readOutput(await timer.race(invoke(runner, call, timer.signal)));
  } catch (err) {
    const ms = Date.now() - started;
    if (timer.timedOut) return fail(opts, reservation.id, call, "timeout", "timeout", null, true, ms);
    const { reason, code, charged } = classify(err);
    if (reason === "invalid") {
      const usage = await settle(opts, reservation.id, call, null, charged, ms, "invalid", code);
      return { ok: false, reason: "invalid", errors: [JSON_MODE_NOT_MET], raw: "", usage };
    }
    return fail(opts, reservation.id, call, reason, code, null, charged, ms);
  } finally {
    timer.clear();
  }

  const ms = Date.now() - started;
  const result = interpret(output.response);
  if (result.ok) {
    const usage = await settle(opts, reservation.id, call, output.usage, true, ms, "ok");
    return { ok: true, value: result.value, usage };
  }
  if ("empty" in result) return fail(opts, reservation.id, call, "error", "empty", output.usage, true, ms);
  const usage = await settle(opts, reservation.id, call, output.usage, true, ms, "invalid", "parse");
  return { ok: false, reason: "invalid", errors: result.errors, raw: result.raw, usage };
}

/** The error sent back for the retry when Workers AI reports that the model couldn't meet the JSON schema. */
export const JSON_MODE_NOT_MET = "The answer did not match the JSON schema. Return one JSON object that matches it.";

// ---------------------------------------------------------------------------------------------------------------
// Budget, settling and the log line
// ---------------------------------------------------------------------------------------------------------------

async function reserve(
  opts: AiCallOptions,
  call: PreparedCall,
): Promise<{ ok: true; id: string } | { ok: false; failure: AiFailure }> {
  let answer: Awaited<ReturnType<Ledger["reserve"]>>;
  try {
    answer = await opts.ledger.reserve(call.estimate);
  } catch {
    writeLog(opts, { kind: call.kind, status: "error", code: "ledger" });
    return { ok: false, failure: { ok: false, reason: "error" } };
  }
  if (answer.ok) return { ok: true, id: answer.id };
  writeLog(opts, { kind: call.kind, status: "budget" });
  return { ok: false, failure: { ok: false, reason: "budget", resetsAt: answer.resetsAt } };
}

/**
 * Settles the reservation and logs the call. With reported usage, the Neurons come from it. Without, a `charged`
 * call settles with the estimate, and a call Workers AI refused settles with 0.
 */
async function settle(
  opts: AiCallOptions,
  id: string,
  call: PreparedCall,
  reported: TokenUsage | null,
  charged: boolean,
  ms: number,
  status: string,
  code?: string,
): Promise<UsageRecord> {
  let usage: UsageRecord;
  if (reported !== null) {
    usage = {
      kind: call.kind,
      promptTokens: reported.promptTokens,
      completionTokens: reported.completionTokens,
      neurons: neuronsFor(reported.promptTokens, reported.completionTokens),
      ms,
      estimated: false,
    };
  } else if (charged) {
    usage = {
      kind: call.kind,
      promptTokens: call.promptEstimate,
      completionTokens: call.params.max_tokens,
      neurons: call.estimate,
      ms,
      estimated: true,
    };
  } else {
    usage = { kind: call.kind, promptTokens: 0, completionTokens: 0, neurons: 0, ms, estimated: false };
  }

  try {
    await opts.ledger.settle(id, usage.neurons);
  } catch {
    writeLog(opts, { kind: call.kind, status: "error", code: "settle" });
  }
  writeLog(opts, {
    kind: call.kind,
    ms,
    in: usage.promptTokens,
    out: usage.completionTokens,
    neurons: usage.neurons,
    status,
    ...(code === undefined ? {} : { code }),
  });
  return usage;
}

async function fail(
  opts: AiCallOptions,
  id: string,
  call: PreparedCall,
  reason: Exclude<AiFailureReason, "budget">,
  code: string,
  reported: TokenUsage | null,
  charged: boolean,
  ms: number,
): Promise<AiFailure> {
  const usage = await settle(opts, id, call, reported, charged, ms, reason, code);
  return reason === "quota"
    ? { ok: false, reason, resetsAt: resetsAt(opts.today), usage }
    : { ok: false, reason, usage };
}

function writeLog(opts: AiCallOptions, fields: LogFields): void {
  try {
    opts.log?.("ai_call", fields);
  } catch {
    // A failing log line must never fail the call.
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------------------------------------------

/**
 * What an error from Workers AI means. `charged` is false only for the refusals that happen before the model runs:
 * the daily allocation used up and out of capacity. The code is the four-digit Workers AI code, or a short word.
 */
function classify(err: unknown): { reason: "quota" | "error" | "invalid"; code: string; charged: boolean } {
  const message = err instanceof Error ? err.message : typeof err === "string" ? err : "";
  const code = /(?:^|\D)(\d{4}):/.exec(message)?.[1] ?? null;
  if ((code !== null && DAILY_ALLOCATION_CODES.has(code)) || /daily free allocation/i.test(message)) {
    return { reason: "quota", code: code ?? "quota", charged: false };
  }
  if (/JSON Mode couldn't be met/i.test(message)) return { reason: "invalid", code: code ?? "json_mode", charged: true };
  if (code === CAPACITY_CODE) return { reason: "error", code, charged: false };
  return { reason: "error", code: code ?? "unknown", charged: true };
}

// ---------------------------------------------------------------------------------------------------------------
// Reading what the model returned
// ---------------------------------------------------------------------------------------------------------------

interface TokenUsage {
  promptTokens: number;
  completionTokens: number;
}

/** The token counts in a `usage` object, or null unless both are whole numbers of at least 0. */
function readUsage(value: unknown): TokenUsage | null {
  if (!isRecord(value)) return null;
  const promptTokens = value.prompt_tokens;
  const completionTokens = value.completion_tokens;
  if (!isCount(promptTokens) || !isCount(completionTokens)) return null;
  return { promptTokens, completionTokens };
}

function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

/** The `response` and `usage` of a non-streamed answer. The binding may also return the response as a bare string. */
function readOutput(raw: unknown): { response: unknown; usage: TokenUsage | null } {
  if (typeof raw === "string") return { response: raw, usage: null };
  if (!isRecord(raw)) return { response: undefined, usage: null };
  return { response: raw.response, usage: readUsage(raw.usage) };
}

function rawText(response: unknown): string {
  if (typeof response === "string") return response;
  if (response === undefined) return "";
  try {
    return JSON.stringify(response) ?? "";
  } catch {
    return "";
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isReadableStream(value: unknown): value is ReadableStream<unknown> {
  return isRecord(value) && typeof (value as { getReader?: unknown }).getReader === "function";
}

/**
 * The text of one stream event. Workers AI puts it in `response`, and its OpenAI-style events also carry it in
 * `choices[0].delta.content`. A piece that is only digits arrives in `response` as a JSON number ("1" as 1, seen live
 * on 2026-12-10), while the delta keeps the string. So a non-empty delta string wins, then a `response` string, and a
 * `response` number is read back as text only when there is no delta. Anything else gives "".
 */
function pieceOf(event: Record<string, unknown>): string {
  const choices = event.choices;
  if (Array.isArray(choices) && isRecord(choices[0]) && isRecord(choices[0].delta)) {
    const content = choices[0].delta.content;
    if (typeof content === "string" && content !== "") return content;
  }
  const response = event.response;
  if (typeof response === "string") return response;
  if (typeof response === "number" && Number.isFinite(response)) return String(response);
  return "";
}

/**
 * Reads a Workers AI event stream. Each `data:` line is one event. A line identical to the previous `data:` line is
 * dropped, since the random `p` padding makes a real new event differ. `data: [DONE]` ends the stream. Each event's
 * non-empty text (pieceOf) goes to `onText`, and the last `usage` seen is kept. Lines may arrive split across chunks.
 */
function sseParser(onText: (piece: string) => void): {
  readonly text: string;
  readonly usage: TokenUsage | null;
  readonly done: boolean;
  push(chunk: unknown): void;
  end(): void;
  whole(text: string, usage: TokenUsage | null): void;
} {
  const decoder = new TextDecoder();
  let buffer = "";
  let previous: string | null = null;
  let text = "";
  let usage: TokenUsage | null = null;
  let done = false;

  const line = (raw: string): void => {
    const current = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    if (done || !current.startsWith("data:")) return;
    if (current === previous) return;
    previous = current;
    const data = current.slice(current.startsWith("data: ") ? 6 : 5);
    if (data === "[DONE]") {
      done = true;
      return;
    }
    let event: unknown;
    try {
      event = JSON.parse(data);
    } catch {
      return;
    }
    if (!isRecord(event)) return;
    usage = readUsage(event.usage) ?? usage;
    const piece = pieceOf(event);
    if (piece !== "") {
      text += piece;
      onText(piece);
    }
  };

  const lines = (): void => {
    let nl = buffer.indexOf("\n");
    while (nl >= 0 && !done) {
      const one = buffer.slice(0, nl);
      buffer = buffer.slice(nl + 1);
      line(one);
      nl = buffer.indexOf("\n");
    }
  };

  return {
    get text() {
      return text;
    },
    get usage() {
      return usage;
    },
    get done() {
      return done;
    },
    push(chunk) {
      if (typeof chunk === "string") buffer += chunk;
      else if (chunk instanceof Uint8Array) buffer += decoder.decode(chunk, { stream: true });
      else if (chunk instanceof ArrayBuffer) buffer += decoder.decode(new Uint8Array(chunk), { stream: true });
      lines();
    },
    end() {
      buffer += decoder.decode();
      lines();
      if (buffer !== "") line(buffer);
      buffer = "";
    },
    whole(all, reported) {
      usage = reported;
      if (all !== "") {
        text = all;
        onText(all);
      }
      done = true;
    },
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Timeouts
// ---------------------------------------------------------------------------------------------------------------

/** Calls the runner, turning a synchronous throw into a rejected promise. */
async function invoke(runner: ModelRunner, call: PreparedCall, signal: AbortSignal): Promise<unknown> {
  return runner.run(call.model, call.inputs, { signal });
}

/**
 * Timers that abort one call. `after(ms)` starts a timer and returns a function that stops it. When any timer fires,
 * `timedOut` is set, the signal aborts, and every promise passed to `race` rejects.
 */
function deadline(): {
  readonly signal: AbortSignal;
  readonly timedOut: boolean;
  after(ms: number): () => void;
  race<T>(promise: Promise<T>): Promise<T>;
  clear(): void;
} {
  const controller = new AbortController();
  const timers: ReturnType<typeof setTimeout>[] = [];
  let timedOut = false;
  const aborted = new Promise<never>((_resolve, reject) => {
    controller.signal.addEventListener("abort", () => reject(new Error("timeout")), { once: true });
  });
  // The race below handles this rejection; this keeps it from counting as unhandled when nothing is racing.
  aborted.catch(() => undefined);

  return {
    signal: controller.signal,
    get timedOut() {
      return timedOut;
    },
    after(ms) {
      const timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, ms);
      timers.push(timer);
      return () => clearTimeout(timer);
    },
    race(promise) {
      return Promise.race([promise, aborted]);
    },
    clear() {
      for (const timer of timers) clearTimeout(timer);
    },
  };
}

function cancel(reader: ReadableStreamDefaultReader<unknown>): void {
  reader.cancel().catch(() => undefined);
}
