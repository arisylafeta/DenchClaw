// Buyer wants in Alex's Claude chat (relay_wants, relay_want_close): the words he uses and the row change they make.
// Pure, so it is tested without a database.

/** Not filled reasons, as the plan lists them (17 Dec 2026). The SQL check on demand_status_reason and the tool
 * description in relay_chat_mcp.py hold the same list; test_relay_chat_mcp.py checks they agree. */
export const NOT_FILLED_REASONS = [
  "no_supply", "price_gap", "bought_elsewhere", "lost_to_our_buyer", "spec_changed", "no_reply", "no_longer_needed",
  "stopped_buying",
] as const;
export type NotFilledReason = (typeof NOT_FILLED_REASONS)[number];

export type WantSize = "bulk" | "small" | "unknown";
const SIZES: readonly WantSize[] = ["bulk", "small", "unknown"];

/** The size filter as Alex types it ("Bulk", " small "), "all" when none is given, or an error naming the sizes. */
export function parseWantSize(v: unknown): WantSize | "all" | { error: string } {
  const size = typeof v === "string" ? v.trim().toLowerCase() : "";
  if (!size || size === "all") return "all";
  return (SIZES as readonly string[]).includes(size) ? (size as WantSize)
    : { error: `size is bulk, small, unknown or all, not "${String(v)}".` };
}

/** A want's code as Alex says it: "W-7f3a", "w-7f3a" or just "7f3a". Ids pass through. */
export function wantRef(v: string): string {
  const ref = v.trim();
  return /^[0-9a-f]{4,8}$/i.test(ref) ? `W-${ref}` : ref;
}

/** A closed line's outcome in words: "filled", "filled, short of the full quantity" or "not filled (no supply)". */
export function outcomeWords(status: string | null, reason: string | null, short = false): string {
  if (status === "filled") return short ? "filled, short of the full quantity" : "filled";
  if (status === "not_filled") return `not filled (${(reason ?? "no reason").replace(/_/g, " ")})`;
  return (status ?? "no status").replace(/_/g, " ");
}

/** The row change closing a want makes. Status is always closed; the legacy closed_reason keeps old pages right. */
export type ClosePlan = {
  closed_reason: string;
  demand_status: "filled" | "not_filled";
  demand_status_reason: NotFilledReason | null;
  filled_short: boolean;
};

/** The legacy closed_reason each outcome writes, so pages and jobs that still read it agree with the new status.
 * Reasons with no legacy word close as expired: the wants sync then keeps the product as history. */
const LEGACY_REASON: Record<NotFilledReason, string> = {
  no_supply: "expired", price_gap: "expired", bought_elsewhere: "bought_elsewhere", lost_to_our_buyer: "expired",
  spec_changed: "expired", no_reply: "expired", no_longer_needed: "no_longer_needed", stopped_buying: "no_longer_needed",
};

const words = (v: string) => v.trim().toLowerCase().replace(/[\s-]+/g, "_");
const REASONS = NOT_FILLED_REASONS.join(", ");

/** The change closing a want makes, or an error in plain words. Standing demand (a Repeat line, or a standing ask not
 * yet reviewed for Repeat) never closes as filled (each deal is a fill on it) and closes as not filled only when the
 * buyer stopped buying. short marks a fill that stopped before the full quantity. */
export function closePlan(outcome: string, reason: string, standing: boolean, short = false): ClosePlan | { error: string } {
  const out = words(outcome);
  if (out === "filled") {
    if (standing) return { error: "This is standing demand: it stays open and each deal is a fill on it. Close it only if they stopped buying (not_filled, stopped_buying)." };
    return { closed_reason: "bought_from_us", demand_status: "filled", demand_status_reason: null, filled_short: short };
  }
  if (out !== "not_filled") return { error: `"${outcome}" is not an outcome: say filled or not_filled.` };
  if (short) return { error: "short goes only with filled: a fill that stopped before the full quantity." };
  if (!reason.trim()) return { error: `Not filled needs a reason: one of ${REASONS}.` };
  const why = words(reason) as NotFilledReason;
  if (!NOT_FILLED_REASONS.includes(why)) return { error: `"${reason}" is not a reason: use one of ${REASONS}.` };
  if (standing && why !== "stopped_buying") return { error: "This is standing demand: it closes as not filled only when the buyer stopped buying (reason stopped_buying)." };
  return { closed_reason: LEGACY_REASON[why], demand_status: "not_filled", demand_status_reason: why, filled_short: false };
}
