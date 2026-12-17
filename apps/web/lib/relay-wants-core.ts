// Closing a buyer want from Alex's Claude chat (relay_want_close): the outcome words he uses, and the row change they
// make. Pure, so it is tested without a database.

/** Not filled reasons, as the plan lists them (17 Dec 2026). */
export const NOT_FILLED_REASONS = [
  "no_supply", "price_gap", "bought_elsewhere", "lost_to_our_buyer", "spec_changed", "no_reply", "no_longer_needed",
  "stopped_buying",
] as const;
export type NotFilledReason = (typeof NOT_FILLED_REASONS)[number];

export type WantSize = "bulk" | "small" | "unknown";
export const isWantSize = (v: unknown): v is WantSize => v === "bulk" || v === "small" || v === "unknown";

export type ClosePlan = {
  status: "closed";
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

/** The change closing a want makes, or an error in plain words. Standing demand (a Repeat line, or a standing ask not
 * yet reviewed for Repeat) never closes as filled (each deal is a fill on it) and closes as not filled only when the
 * buyer stopped buying. */
export function closePlan(outcome: string, reason: string, standing: boolean, short = false): ClosePlan | { error: string } {
  const out = words(outcome);
  if (out === "filled") {
    if (standing) return { error: "A repeat or standing line stays open: each deal is a fill on it. Close it only if they stopped buying (not_filled, stopped_buying)." };
    return { status: "closed", closed_reason: "bought_from_us", demand_status: "filled", demand_status_reason: null, filled_short: short };
  }
  if (out !== "not_filled") return { error: "outcome is filled or not_filled." };
  const why = words(reason) as NotFilledReason;
  if (!NOT_FILLED_REASONS.includes(why)) return { error: `reason is one of: ${NOT_FILLED_REASONS.join(", ")}.` };
  if (standing && why !== "stopped_buying") return { error: "A repeat or standing line closes only when the buyer stopped buying (reason stopped_buying)." };
  return { status: "closed", closed_reason: LEGACY_REASON[why], demand_status: "not_filled", demand_status_reason: why, filled_short: false };
}
