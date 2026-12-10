import { afterEach, describe, expect, it, vi } from "vitest";
import { getVisitorId, VISITOR_ID_KEY, type VisitorStorage } from "../../client/visitor";
import { isVisitorId } from "../../src/shared/visitor-id";

// Unit tests for the browser Visitor_Id helper (Requirements 1.1 and 1.2), with a fake localStorage.

const STORED = "3f2a9c1e-7b4d-4e2a-9c1f-0a1b2c3d4e5f";

function fakeStorage(initial: Record<string, string> = {}): VisitorStorage & { data: Map<string, string> } {
  const data = new Map(Object.entries(initial));
  return {
    data,
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => {
      data.set(key, String(value));
    },
  };
}

const blockedStorage: VisitorStorage = {
  getItem() {
    throw new DOMException("The operation is insecure.", "SecurityError");
  },
  setItem() {
    throw new DOMException("The operation is insecure.", "SecurityError");
  },
};

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("getVisitorId", () => {
  it("creates, stores and returns a valid version 4 id on first load", () => {
    const storage = fakeStorage();
    const id = getVisitorId(storage);
    expect(isVisitorId(id)).toBe(true);
    expect(storage.data.get(VISITOR_ID_KEY)).toBe(id);
  });

  it("reuses the stored id on the next load", () => {
    const storage = fakeStorage();
    const first = getVisitorId(storage);
    const makeId = vi.fn(() => crypto.randomUUID());
    expect(getVisitorId(storage, makeId)).toBe(first);
    expect(makeId).not.toHaveBeenCalled();
  });

  it("reuses an id stored by an earlier page", () => {
    const storage = fakeStorage({ [VISITOR_ID_KEY]: STORED });
    expect(getVisitorId(storage)).toBe(STORED);
    expect(storage.data.get(VISITOR_ID_KEY)).toBe(STORED);
  });

  it("replaces a malformed stored value", () => {
    for (const bad of ["", "not-an-id", ` ${STORED}`, `{${STORED}}`, "3f2a9c1e-7b4d-1e2a-9c1f-0a1b2c3d4e5f"]) {
      const storage = fakeStorage({ [VISITOR_ID_KEY]: bad });
      const id = getVisitorId(storage);
      expect(isVisitorId(id)).toBe(true);
      expect(id).not.toBe(bad);
      expect(storage.data.get(VISITOR_ID_KEY)).toBe(id);
    }
  });

  it("replaces an uppercase stored id, which the Worker refuses", () => {
    const storage = fakeStorage({ [VISITOR_ID_KEY]: STORED.toUpperCase() });
    const id = getVisitorId(storage);
    expect(isVisitorId(id)).toBe(true);
    expect(id).not.toBe(STORED.toUpperCase());
    expect(storage.data.get(VISITOR_ID_KEY)).toBe(id);
  });

  it("returns a valid id, the same one for the whole page load, when storage throws", () => {
    const first = getVisitorId(blockedStorage);
    expect(isVisitorId(first)).toBe(true);
    expect(getVisitorId(blockedStorage)).toBe(first);
  });

  it("returns a valid id when reading works but writing throws", () => {
    const storage: VisitorStorage = {
      getItem: () => null,
      setItem() {
        throw new DOMException("The quota has been exceeded.", "QuotaExceededError");
      },
    };
    const id = getVisitorId(storage);
    expect(isVisitorId(id)).toBe(true);
    expect(getVisitorId(storage)).toBe(id);
  });

  it("uses the global localStorage by default", () => {
    const storage = fakeStorage();
    vi.stubGlobal("localStorage", storage);
    const id = getVisitorId();
    expect(isVisitorId(id)).toBe(true);
    expect(storage.data.get(VISITOR_ID_KEY)).toBe(id);
  });

  it("does not throw when reading the global localStorage throws", () => {
    // Browsers that block site storage throw on the `localStorage` getter itself.
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      get() {
        throw new DOMException("The operation is insecure.", "SecurityError");
      },
    });
    try {
      expect(isVisitorId(getVisitorId())).toBe(true);
    } finally {
      if (descriptor) {
        Object.defineProperty(globalThis, "localStorage", descriptor);
      } else {
        delete (globalThis as { localStorage?: unknown }).localStorage;
      }
    }
  });
});
