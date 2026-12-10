import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { isVisitorId } from "../../src/shared/visitor-id";

// Example tests for the Visitor_Id validator (Requirement 1.4). visitor-id.property.test.ts has the property test.

const VALID = "3f2a9c1e-7b4d-4e2a-9c1f-0a1b2c3d4e5f";

describe("isVisitorId", () => {
  it("accepts a lowercase version 4 UUID", () => {
    expect(isVisitorId(VALID)).toBe(true);
  });

  it("accepts each of the four variant nibbles", () => {
    for (const variant of ["8", "9", "a", "b"]) {
      expect(isVisitorId(`3f2a9c1e-7b4d-4e2a-${variant}c1f-0a1b2c3d4e5f`)).toBe(true);
    }
  });

  it("accepts what randomUUID returns", () => {
    for (let i = 0; i < 20; i++) {
      expect(isVisitorId(randomUUID())).toBe(true);
    }
  });

  it("rejects uppercase and mixed case", () => {
    expect(isVisitorId(VALID.toUpperCase())).toBe(false);
    expect(isVisitorId("3F2a9c1e-7b4d-4e2a-9c1f-0a1b2c3d4e5f")).toBe(false);
    expect(isVisitorId("3f2a9c1e-7b4d-4e2a-9C1f-0a1b2c3d4e5f")).toBe(false);
  });

  it("rejects other versions", () => {
    for (const version of ["0", "1", "3", "5", "7", "f"]) {
      expect(isVisitorId(`3f2a9c1e-7b4d-${version}e2a-9c1f-0a1b2c3d4e5f`)).toBe(false);
    }
  });

  it("rejects other variants", () => {
    for (const variant of ["0", "7", "c", "f"]) {
      expect(isVisitorId(`3f2a9c1e-7b4d-4e2a-${variant}c1f-0a1b2c3d4e5f`)).toBe(false);
    }
  });

  it("rejects the wrong length", () => {
    expect(isVisitorId("")).toBe(false);
    expect(isVisitorId(VALID.slice(0, -1))).toBe(false);
    expect(isVisitorId(`${VALID}0`)).toBe(false);
    expect(isVisitorId("3f2a9c1e-7b4d-4e2a-9c1f-0a1b2c3d4e5")).toBe(false);
    expect(isVisitorId("3f2a9c1e7b4d4e2a9c1f0a1b2c3d4e5f")).toBe(false);
  });

  it("rejects extra or misplaced characters", () => {
    expect(isVisitorId(` ${VALID}`)).toBe(false);
    expect(isVisitorId(`${VALID} `)).toBe(false);
    expect(isVisitorId(`${VALID}\n`)).toBe(false);
    expect(isVisitorId(`{${VALID}}`)).toBe(false);
    expect(isVisitorId(`urn:uuid:${VALID}`)).toBe(false);
    expect(isVisitorId(`${VALID}/sub`)).toBe(false);
    expect(isVisitorId("3f2a9c1e-7b4d-4e2a-9c1f-0a1b2c3d4e5g")).toBe(false);
    expect(isVisitorId("3f2a9c1e_7b4d_4e2a_9c1f_0a1b2c3d4e5f")).toBe(false);
    expect(isVisitorId("3f2a9c1e7-b4d-4e2a-9c1f-0a1b2c3d4e5f")).toBe(false);
  });

  it("rejects values that are not strings", () => {
    expect(isVisitorId(null as unknown as string)).toBe(false);
    expect(isVisitorId(undefined as unknown as string)).toBe(false);
    expect(isVisitorId(42 as unknown as string)).toBe(false);
  });
});
