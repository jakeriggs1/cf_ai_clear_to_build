// Structured log lines with a field allowlist (Requirement 22.6).
//
// Every log line is one short JSON record. Only the keys in LOG_KEYS are copied from the fields, and only when the
// value is a string, a finite number or a boolean. Everything else is dropped, so typed or pasted user text, model
// output and nested objects can't reach the logs by accident. The visitor field `v` keeps at most its first 8
// characters.

/** The only keys a log record may contain, in the order they are written. */
export const LOG_KEYS = ["evt", "kind", "ms", "in", "out", "neurons", "code", "step", "status", "v"] as const;

export type LogKey = (typeof LOG_KEYS)[number];
export type LogValue = string | number | boolean;

/** What callers pass. Any object is accepted; the helper picks out the allowed keys itself. */
export type LogFields = Readonly<Record<string, unknown>>;

export type LogRecord = { evt: string } & Partial<Record<Exclude<LogKey, "evt">, LogValue>>;

/** The visitor field keeps at most this many characters. */
export const VISITOR_CHARS = 8;

/** Any other string value keeps at most this many characters, so a record stays short. */
export const MAX_STRING_CHARS = 64;

function cleanValue(value: unknown): LogValue | undefined {
  if (typeof value === "string") return value.slice(0, MAX_STRING_CHARS);
  if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
  if (typeof value === "boolean") return value;
  return undefined;
}

/**
 * Builds the record that `log` writes. Pure: it reads only the allowed keys that `fields` owns and never changes
 * `fields`. The `evt` argument always wins over an `evt` key inside `fields`.
 */
export function buildLogRecord(evt: string, fields: LogFields = {}): LogRecord {
  const record: Record<string, LogValue> = { evt: String(evt).slice(0, MAX_STRING_CHARS) };
  if (fields === null || typeof fields !== "object") return record as LogRecord;

  for (const key of LOG_KEYS) {
    if (key === "evt" || !Object.hasOwn(fields, key)) continue;
    const raw = fields[key];
    if (key === "v") {
      // Only a string visitor id is kept, cut to its first 8 characters.
      if (typeof raw === "string") record.v = raw.slice(0, VISITOR_CHARS);
      continue;
    }
    const value = cleanValue(raw);
    if (value !== undefined) record[key] = value;
  }
  return record as LogRecord;
}

/** Returns the JSON line that `log` writes. */
export function formatLogRecord(evt: string, fields: LogFields = {}): string {
  return JSON.stringify(buildLogRecord(evt, fields));
}

/** Writes one JSON line with `console.log`. */
export function log(evt: string, fields: LogFields = {}): void {
  console.log(formatLogRecord(evt, fields));
}

/** Writes one JSON line with `console.error`, with the same filtering as `log`. */
export function logError(evt: string, fields: LogFields = {}): void {
  console.error(formatLogRecord(evt, fields));
}
