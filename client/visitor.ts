// The browser side of the Visitor_Id (Requirements 1.1 and 1.2).
//
// The Board_UI names its Plan_Agent instance with a Visitor_Id kept in localStorage under "ctb.visitorId". On load it
// reuses a stored id when the id passes the same check the Worker applies (a lowercase version 4 UUID). Otherwise it
// creates a new one with crypto.randomUUID() and stores it. A stored id that fails the check, including an uppercase
// one, is replaced, because the Worker would refuse it with a 400.
//
// Some browsers block site storage (private modes, strict cookie settings). Then reading or writing localStorage
// throws, and the helper falls back to one id held in memory for the rest of this page load. The visitor gets a
// working session that is not remembered on the next load. The helper never throws because of storage.

import { isVisitorId } from "../src/shared/visitor-id";

/** The localStorage key that holds the Visitor_Id. */
export const VISITOR_ID_KEY = "ctb.visitorId";

/** The part of the Web Storage API the helper uses. Tests pass a fake. */
export type VisitorStorage = Pick<Storage, "getItem" | "setItem">;

// Used when localStorage can't be reached at all. Both methods throw, so getVisitorId takes its in-memory path.
const NO_STORAGE: VisitorStorage = {
  getItem() {
    throw new Error("localStorage is not available");
  },
  setItem() {
    throw new Error("localStorage is not available");
  },
};

// The id used for this page load when storage fails. Set once, on the first failure.
let pageOnlyId: string | null = null;

// Reading `window.localStorage` itself throws a SecurityError when the browser blocks site storage, so the default
// argument can't be a bare `localStorage`.
function browserStorage(): VisitorStorage {
  try {
    return globalThis.localStorage ?? NO_STORAGE;
  } catch {
    return NO_STORAGE;
  }
}

/**
 * Returns this browser's Visitor_Id. Reuses a valid stored id; otherwise creates one with `makeId`, stores it and
 * returns it. If storage throws, returns an id kept in memory for this page load instead.
 */
export function getVisitorId(
  storage: VisitorStorage = browserStorage(),
  makeId: () => string = () => crypto.randomUUID(),
): string {
  let stored: string | null;
  try {
    stored = storage.getItem(VISITOR_ID_KEY);
  } catch {
    pageOnlyId ??= makeId();
    return pageOnlyId;
  }
  if (typeof stored === "string" && isVisitorId(stored)) {
    return stored;
  }

  const id = makeId();
  try {
    storage.setItem(VISITOR_ID_KEY, id);
  } catch {
    // Reading worked but writing didn't (for example, the storage quota is full). Keep one id for this page load.
    pageOnlyId ??= id;
    return pageOnlyId;
  }
  return id;
}
