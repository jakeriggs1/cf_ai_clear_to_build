// The zod schemas for model output: the routing answer that says whether a message is an update, a question or
// something else, and the changes an update proposes (see "Change input" and "The model contract" in the design).
//
// The change schema is flat: one object per change, with every field except `type` optional. validateChanges in
// src/engine/validate.ts then checks the fields each type needs against the plan. The engine has its own plain
// ChangeInput type, because it can't import zod; a compile-time check below keeps the two in step.
//
// routeOutputJsonSchema is the JSON Schema sent to Workers AI as `response_format.json_schema`. It is generated with
// z.toJSONSchema and these options:
// - target "draft-07", the JSON Schema version closest to the plain objects in the Workers AI JSON Mode docs;
// - io "input", so it describes exactly what parseRouteOutput accepts: fields with a default (changes, lookup and
//   its lists) are optional, and a plain {"kind":"other"} is a full answer;
// - the "$schema" key removed, since the docs' examples send a bare schema object.

import { z } from "zod";
import { CHANGE_TYPES, MAX_CHANGES, MAX_SPLIT_PARTS, MIN_SPLIT_PARTS } from "../engine/changes";
import type { ChangeInput } from "../engine/changes";
import { coerceNumbers } from "../engine/validate";

export const LotRefSchema = z.object({
  po: z.string().max(20),
  part: z.string().max(20).optional(),
  partner: z.string().max(40).optional(),
  current_date: z.string().max(10).optional(),
});

export const SplitPartSchema = z.object({
  qty: z.number(),
  date: z.string().max(10),
});

export const ChangeInputSchema = z.object({
  type: z.enum(CHANGE_TYPES),
  /** lot_date, lot_split, lot_qty, lot_received */
  lot: LotRefSchema.optional(),
  /** lot_date, build_start */
  new_date: z.string().max(10).optional(),
  /** lot_split */
  splits: z.array(SplitPartSchema).min(MIN_SPLIT_PARTS).max(MAX_SPLIT_PARTS).optional(),
  /** lot_qty */
  new_qty: z.number().optional(),
  /** lot_received, new_lot */
  qty: z.number().optional(),
  /** lot_received (the received date), new_lot (the promised date) */
  date: z.string().max(10).optional(),
  /** new_lot */
  po: z.string().max(20).optional(),
  /** new_lot */
  part: z.string().max(20).optional(),
  /** new_lot */
  partner: z.string().max(40).optional(),
  /** build_start, build_racks */
  build: z.string().max(20).optional(),
  /** build_racks */
  racks: z.number().optional(),
});

export const LookupSchema = z.object({
  builds: z.array(z.string().max(20)).max(8).default(() => []),
  suppliers: z.array(z.string().max(40)).max(5).default(() => []),
  parts: z.array(z.string().max(20)).max(8).default(() => []),
  pos: z.array(z.string().max(20)).max(8).default(() => []),
});

export const RouteOutputSchema = z.object({
  kind: z.enum(["update", "question", "other"]),
  changes: z.array(ChangeInputSchema).max(MAX_CHANGES).default(() => []),
  lookup: LookupSchema.default(() => ({ builds: [], suppliers: [], parts: [], pos: [] })),
  note: z.string().max(200).optional(),
});

export type RouteOutput = z.output<typeof RouteOutputSchema>;
export type RouteLookup = z.output<typeof LookupSchema>;

// Compile-time check: a change the schema accepts is a valid engine ChangeInput. If the two drift apart, this line
// stops the typecheck.
type AssertAssignable<T extends U, U> = T;
type ChangeInputSchemaMatchesEngine = AssertAssignable<z.output<typeof ChangeInputSchema>, ChangeInput>;

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    for (const item of Object.values(value)) deepFreeze(item);
    Object.freeze(value);
  }
  return value;
}

// The plain, JSON-only form of the generated schema, without "$schema" and without zod's hidden "~standard" key.
function routeJsonSchema(): Readonly<Record<string, unknown>> {
  const generated = z.toJSONSchema(RouteOutputSchema, { target: "draft-07", io: "input" });
  const plain = JSON.parse(JSON.stringify(generated)) as Record<string, unknown>;
  delete plain.$schema;
  return deepFreeze(plain);
}

/** The JSON Schema for `response_format: { type: "json_schema", json_schema }` on the routing call. Frozen. */
export const routeOutputJsonSchema: Readonly<Record<string, unknown>> = routeJsonSchema();

export type ParseRouteResult =
  | { ok: true; value: RouteOutput; dropped: number }
  | { ok: false; errors: string[] };

// The most errors returned for one answer, so the retry prompt stays short.
const MAX_ERRORS = 10;

const CHANGE_TYPE_SET: ReadonlySet<string> = new Set(CHANGE_TYPES);

function hasKnownType(change: unknown): boolean {
  if (change === null || typeof change !== "object" || Array.isArray(change)) return false;
  const type = (change as { type?: unknown }).type;
  return typeof type === "string" && CHANGE_TYPE_SET.has(type);
}

// "changes[0].splits[1].qty" from a zod issue path.
function formatPath(path: readonly PropertyKey[]): string {
  let out = "";
  for (const key of path) {
    if (typeof key === "number") out += `[${key}]`;
    else out += out === "" ? String(key) : `.${String(key)}`;
  }
  return out;
}

// The text of an answer, with a Markdown code fence around it removed.
function stripCodeFence(text: string): string {
  const t = text.trim();
  const match = /^```[a-zA-Z]*\s*\n?([\s\S]*?)\n?```$/.exec(t);
  return match === null ? t : match[1].trim();
}

/**
 * Reads the routing model's answer: an object, or a JSON string of one (Workers AI can return either).
 *
 * 1. A string is parsed as JSON, after removing a Markdown code fence if there is one.
 * 2. coerceNumbers turns quantities written as strings into numbers (Requirement 7.5).
 * 3. Any change whose `type` is not one of the seven is dropped and counted in `dropped` (Requirement 20.4).
 * 4. The rest is checked against RouteOutputSchema. Unknown keys are removed.
 *
 * On failure, `errors` holds up to 10 short plain-words strings, each naming the field, for the retry prompt.
 */
export function parseRouteOutput(raw: unknown): ParseRouteResult {
  let value: unknown = raw;
  if (typeof raw === "string") {
    try {
      value = JSON.parse(stripCodeFence(raw));
    } catch {
      return { ok: false, errors: ["The answer is not valid JSON. Return one JSON object only."] };
    }
  }
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return { ok: false, errors: ["The answer must be one JSON object."] };
  }

  const coerced = coerceNumbers(value) as Record<string, unknown>;
  let dropped = 0;
  if (Array.isArray(coerced.changes)) {
    const kept = coerced.changes.filter(hasKnownType);
    dropped = coerced.changes.length - kept.length;
    coerced.changes = kept;
  }

  const result = RouteOutputSchema.safeParse(coerced);
  if (result.success) return { ok: true, value: result.data, dropped };

  const errors = result.error.issues.slice(0, MAX_ERRORS).map((issue) => {
    const path = formatPath(issue.path);
    const text = path === "" ? issue.message : `${path}: ${issue.message}`;
    return text.length > 200 ? text.slice(0, 197) + "..." : text;
  });
  return { ok: false, errors };
}
