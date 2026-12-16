import "server-only";
import { readFileSync } from "node:fs";
import { createHash, timingSafeEqual } from "node:crypto";

/** Server-to-server calls (the weekly learning run, later pre-drafting) carry this secret; it lives in a 0600 file. */
const SECRET_FILE = "/root/.hermes/workspace/secrets/relay-internal.secret";

/** The internal secret, or null when it can't be read or is too short to trust. */
export function internalSecret(): string | null {
  try {
    const secret = readFileSync(process.env.RELAY_INTERNAL_SECRET_FILE || SECRET_FILE, "utf8").trim();
    return secret.length >= 32 ? secret : null;
  } catch { return null; }
}

export function internalAuthorised(request: Request): boolean {
  const expected = internalSecret();
  if (!expected) return false;
  const given = (request.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "");
  const digest = (v: string) => createHash("sha256").update(v).digest();
  return timingSafeEqual(digest(given), digest(expected));
}
