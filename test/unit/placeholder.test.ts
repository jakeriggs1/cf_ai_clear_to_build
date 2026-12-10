import { describe, expect, it } from "vitest";

// Placeholder that proves the Node "unit" project runs. Task 2 adds the engine tests.
describe("unit project", () => {
  it("runs in Node", () => {
    expect(typeof process.versions.node).toBe("string");
  });
});
