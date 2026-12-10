// The Visitor_Id check (Requirement 1.4), shared by the Worker and the Board_UI.
//
// A Visitor_Id is a version 4 UUID written in lowercase, which is the form `crypto.randomUUID()` returns. The check
// is exact: 36 characters, dashes in the usual places, version nibble 4, variant nibble 8, 9, a or b, and lowercase
// hex only. Anything else, including uppercase, braces, a `urn:uuid:` prefix or surrounding whitespace, is refused.
//
// This file uses no Worker or browser APIs, so both the server and the client bundle can import it.

const VISITOR_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/** True when `s` is a well-formed lowercase version 4 UUID. */
export function isVisitorId(s: string): boolean {
  // The type check guards plain JavaScript callers and values read from storage.
  return typeof s === "string" && VISITOR_ID_PATTERN.test(s);
}
