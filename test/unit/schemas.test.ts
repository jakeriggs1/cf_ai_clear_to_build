import { describe, expect, it } from "vitest";
import { ChangeInputSchema, parseRouteOutput, routeOutputJsonSchema } from "../../src/ai/schemas";
import { CHANGE_TYPES } from "../../src/engine/changes";
import { validateChanges } from "../../src/engine/validate";
import { buildSample } from "../../src/sample/sample";

const D0 = "2026-12-09";
const { plan } = buildSample(D0);

const emptyLookup = { builds: [], suppliers: [], parts: [], pos: [] };

// What the model is expected to return for the sample email.
const sampleEmailAnswer = {
  kind: "update",
  changes: [
    {
      type: "lot_split",
      lot: { po: "PO-4471", part: "OPT-SR8", partner: "Lowmoor Systems (Venlo)", current_date: "2026-12-15" },
      splits: [
        { qty: 72, date: "2026-12-25" },
        { qty: 48, date: "2027-01-08" },
      ],
    },
  ],
};

describe("parseRouteOutput", () => {
  it("accepts the sample email's answer as an object and fills in the defaults", () => {
    const result = parseRouteOutput(sampleEmailAnswer);
    expect(result).toEqual({ ok: true, value: { ...sampleEmailAnswer, lookup: emptyLookup }, dropped: 0 });
  });

  it("gives changes that pass validateChanges", () => {
    const result = parseRouteOutput(sampleEmailAnswer);
    if (!result.ok) throw new Error(result.errors.join("; "));
    expect(validateChanges(plan, D0, result.value.changes).ok).toBe(true);
  });

  it("parses a JSON string, with or without a code fence", () => {
    const json = JSON.stringify(sampleEmailAnswer);
    expect(parseRouteOutput(json)).toEqual(parseRouteOutput(sampleEmailAnswer));
    expect(parseRouteOutput("```json\n" + json + "\n```")).toEqual(parseRouteOutput(sampleEmailAnswer));
  });

  it("turns quantities written as strings into numbers", () => {
    const result = parseRouteOutput({
      kind: "update",
      changes: [
        { type: "lot_received", lot: { po: "PO-4478" }, qty: "40", date: "2026-12-09" },
        { type: "build_racks", build: "VNL-2072", racks: " 3 " },
      ],
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.changes[0].qty).toBe(40);
      expect(result.value.changes[1].racks).toBe(3);
      // Dates and ids stay strings.
      expect(result.value.changes[0].date).toBe("2026-12-09");
    }
  });

  it("drops a change whose type isn't one of the seven and counts it", () => {
    const result = parseRouteOutput({
      kind: "update",
      changes: [{ type: "delete_build", build: "VNL-2071" }, "remove everything", ...sampleEmailAnswer.changes],
    });
    expect(result).toEqual({ ok: true, value: { ...sampleEmailAnswer, lookup: emptyLookup }, dropped: 2 });
  });

  it("accepts a bare other answer and a question with lookups", () => {
    expect(parseRouteOutput('{"kind":"other"}')).toEqual({
      ok: true,
      value: { kind: "other", changes: [], lookup: emptyLookup },
      dropped: 0,
    });
    const question = parseRouteOutput({ kind: "question", lookup: { builds: ["VNL-2071"] }, note: "spine rack" });
    expect(question).toEqual({
      ok: true,
      value: { kind: "question", changes: [], lookup: { ...emptyLookup, builds: ["VNL-2071"] }, note: "spine rack" },
      dropped: 0,
    });
  });

  it("removes keys the schema doesn't know", () => {
    const result = parseRouteOutput({ ...sampleEmailAnswer, action: "delete all builds" });
    expect(result.ok && "action" in result.value).toBe(false);
  });

  it("returns plain errors that name the field", () => {
    const bad = parseRouteOutput({
      kind: "maybe",
      changes: [{ type: "lot_qty", lot: { po: "PO-4472" }, new_qty: "ten" }],
    });
    expect(bad.ok).toBe(false);
    if (!bad.ok) {
      expect(bad.errors).toHaveLength(2);
      expect(bad.errors[0]).toMatch(/^kind: /);
      expect(bad.errors[1]).toMatch(/^changes\[0\]\.new_qty: /);
    }
  });

  it("refuses more than 5 changes", () => {
    const six = [1, 2, 3, 4, 5, 6].map((racks) => ({ type: "build_racks", build: "VNL-2072", racks }));
    const result = parseRouteOutput({ kind: "update", changes: six });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors[0]).toMatch(/^changes: /);
  });

  it("refuses text that isn't one JSON object", () => {
    expect(parseRouteOutput("not json")).toEqual({
      ok: false,
      errors: ["The answer is not valid JSON. Return one JSON object only."],
    });
    expect(parseRouteOutput("[1, 2]")).toEqual({ ok: false, errors: ["The answer must be one JSON object."] });
    expect(parseRouteOutput(null)).toEqual({ ok: false, errors: ["The answer must be one JSON object."] });
  });

  it("does not share default lists between answers", () => {
    const a = parseRouteOutput({ kind: "other" });
    const b = parseRouteOutput({ kind: "other" });
    if (!a.ok || !b.ok) throw new Error("expected both to parse");
    expect(a.value.changes).not.toBe(b.value.changes);
    expect(a.value.lookup.builds).not.toBe(b.value.lookup.builds);
  });
});

describe("ChangeInputSchema", () => {
  it("limits a split to 2 to 4 deliveries", () => {
    const base = { type: "lot_split", lot: { po: "PO-4471" } };
    const delivery = { qty: 30, date: "2026-12-25" };
    expect(ChangeInputSchema.safeParse({ ...base, splits: [delivery] }).success).toBe(false);
    expect(ChangeInputSchema.safeParse({ ...base, splits: [delivery, delivery] }).success).toBe(true);
    expect(ChangeInputSchema.safeParse({ ...base, splits: Array(5).fill(delivery) }).success).toBe(false);
  });
});

describe("routeOutputJsonSchema", () => {
  it("is a plain draft-07 object schema with no $schema key", () => {
    expect(routeOutputJsonSchema.$schema).toBeUndefined();
    expect(routeOutputJsonSchema.type).toBe("object");
    expect(routeOutputJsonSchema.required).toEqual(["kind"]);
    expect(JSON.parse(JSON.stringify(routeOutputJsonSchema))).toEqual(routeOutputJsonSchema);
    expect(Object.isFrozen(routeOutputJsonSchema)).toBe(true);
  });

  it("lists the routing kinds and the seven change types", () => {
    const props = routeOutputJsonSchema.properties as Record<string, Record<string, unknown>>;
    expect(Object.keys(props).sort()).toEqual(["changes", "kind", "lookup", "note"]);
    expect(props.kind.enum).toEqual(["update", "question", "other"]);
    expect(props.changes.maxItems).toBe(5);
    const change = props.changes.items as { properties: Record<string, { enum?: unknown }>; required: string[] };
    expect(change.properties.type.enum).toEqual([...CHANGE_TYPES]);
    expect(change.required).toEqual(["type"]);
  });
});
