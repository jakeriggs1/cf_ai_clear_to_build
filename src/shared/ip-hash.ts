// The per-IP key for the turn limiter (Requirements 17.3 and 17.8).
//
// The Plan_Agent hashes the client IP as soon as a connection opens and keeps only the first 16 hex characters of the
// hash on that connection. The raw IP is never stored, logged or sent anywhere. The fixed prefix keeps the hash from
// matching a plain SHA-256 of the address.

const PREFIX = "ctb-ip:";

/** How many hex characters of the hash are kept. */
export const IP_HASH_CHARS = 16;

/** The first 16 hex characters of SHA-256("ctb-ip:" + ip). */
export async function hashIp(ip: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(PREFIX + ip));
  let hex = "";
  for (const byte of new Uint8Array(digest)) hex += byte.toString(16).padStart(2, "0");
  return hex.slice(0, IP_HASH_CHARS);
}
