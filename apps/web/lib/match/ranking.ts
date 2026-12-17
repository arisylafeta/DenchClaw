// The one ranking rule for matches (CRM demand plan, 17 Dec 2026, "Matching and ranking"). Every list that orders buyers
// for a lot, or stock for a request, reads this file; nothing else decides the order.
//
//   1. Exactness: part number, then model and generation, then make or family, then chemistry and format only.
//   2. Freshness of the want: open line, then standing confirmed within 3 months, then older standing, then a live saved
//      search, then asked before (closed within 18 months, exact product only), then anything the buyer did not state.
//   3. The buyer: key account, then D tier, then fills history.
//
// Price and quantity are soft. They sit after the three keys and label a gap ("EUR 300 over ceiling"); they never hide
// a buyer or a unit. A want the buyer did not state (inferred, dossier research) ranks below every stated want of the
// same exactness and is labelled as researched wherever it is shown.

/** Exactness levels, best first. The supply side's product tier is this scale. */
export const EXACTNESS = { part: 4, model: 3, make: 2, chemistry: 1, none: 0 } as const;

/**
 * A standing want is "confirmed" until 3 calendar months after the buyer's last word. This mirrors SQL
 * demand_reconfirm_after() (migration 143), which demand_v.reconfirm_due uses for lines that come from demand_v. This
 * copy is for buyer_interest rows, which carry only a date. It counts calendar months, as Postgres does, so it never
 * disagrees with the SQL on a boundary day; a 92 day constant would. supply-matches-v2.test.ts compares the two.
 */
export const STANDING_FRESH_MONTHS = 3;

/** The date `months` calendar months before asOf (YYYY-MM-DD), clamped to the month's end like Postgres date - interval. */
export function monthsBefore(asOf: string, months: number): string {
  const [y, m, d] = day10(asOf).split("-").map(Number);
  const target = new Date(Date.UTC(y, m - 1 - months, 1));
  const last = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0)).getUTCDate();
  target.setUTCDate(Math.min(d, last));
  return target.toISOString().slice(0, 10);
}

/** True when the buyer's last word is old enough for a re-confirm (same rule as demand_v.reconfirm_due). */
export const standingReconfirmDue = (lastWord: string, asOf: string) => day10(lastWord) <= monthsBefore(asOf, STANDING_FRESH_MONTHS);

/** Freshness classes, best first. */
export const FRESHNESS = {
  open: 6, standingConfirmed: 5, standingOlder: 4, savedSearch: 3, askedBefore: 2, researched: 1, none: 0,
} as const;

export type FreshnessLine = { kind: string; lastSeen: string; closedOn?: string | null };

const day10 = (value: string | null | undefined) => (value ?? "").slice(0, 10);

/** What a buyer's line says about how current the want is. */
export function freshnessOf(line: FreshnessLine, asOf: string): number {
  // A closed ask or purchase is history, whatever its kind.
  if (line.closedOn) { return FRESHNESS.askedBefore; }
  switch (line.kind) {
    case "ask": return FRESHNESS.open;
    case "standing": {
      const seen = day10(line.lastSeen);
      return /^\d{4}-\d{2}-\d{2}$/.test(seen) && !standingReconfirmDue(seen, asOf) ? FRESHNESS.standingConfirmed : FRESHNESS.standingOlder;
    }
    case "saved_search": return FRESHNESS.savedSearch;
    // What the buyer said in reply to an offer, and what they bought from a listing of ours: past, stated facts.
    case "interest":
    case "bought": return FRESHNESS.askedBefore;
    case "inferred": return FRESHNESS.researched;
    default: return FRESHNESS.none;
  }
}

/** True for a want the buyer stated. Inferred lines and dossier research are not, and are labelled as researched. */
export const isStatedKind = (kind: string) => kind !== "inferred";
export const RESEARCHED_LABEL = "Researched, not stated by the buyer";

/**
 * The one test for "generic": nothing is named that identifies a product, no make, model, part number or chemistry.
 * Such a line or ask is a marketplace alert only, never a person's list. Both readers call this and only differ in where
 * they read the named things from (a requirement's fields, a line's product key).
 */
export const namesNoProduct = (named: { make?: boolean; model?: boolean; part?: boolean; chemistry?: boolean }) =>
  !(named.make || named.model || named.part || named.chemistry);

/**
 * A buyer line's key says what it names: a part, pack, model or cell key names a product; a broad key names a make, a
 * cell maker or a chemistry unless it is `broad:any-<format>` ("any packs"), while `broad:lfp-packs`,
 * `broad:panasonic-any-cells` and `broad:toyota-nmc-packs` each name something.
 */
export const isGenericLine = (line: { productKey: string }) => {
  const broad = line.productKey.startsWith("broad:");
  const bare = /^broad:any-[a-z]+$/.test(line.productKey);
  return namesNoProduct({ part: !broad, make: broad && !bare });
};

/** The buyer keys: key account, D tier (D1 best), fills history (paid deals with us). */
export type BuyerStanding = { keyAccount?: boolean | null; dTier?: string | null; fills?: number | null };

const D_TIER_SCORE: Record<string, number> = { D1: 4, D2: 3, D3: 2, D4: 1 };
export const dTierScore = (tier: string | null | undefined) => D_TIER_SCORE[String(tier ?? "").toUpperCase()] ?? 0;

/** What a ranked row carries so the comparator needs nothing else. */
export type FitKeys = BuyerStanding & {
  /** A live ask: goes before a buyer row that ties with it on every other key. */
  liveAsk?: boolean;
  /** A stable id (verdict key or company id): the last tiebreak, so the order never depends on the input order. */
  id?: string;
  /** Exactness level (EXACTNESS). */
  productTier: number;
  /** Freshness class (FRESHNESS) of the best line behind the fit. */
  freshness?: number;
  /** Newest date of that line, as a yyyymmdd number; breaks ties inside a freshness class. */
  lineRecency?: number;
  /** A research-only buyer whose site lists other chemistries than the lot: stays in, ranks below the same tier without. */
  chemDiffers?: boolean;
  priceFit?: number;
  priceBasis?: number;
  priceMargin?: number;
  sizeGap?: number;
};

/** Positive when `b` fits better than `a`, like a sort comparator on descending keys. */
export function compareFit(a: FitKeys, b: FitKeys): number {
  return b.productTier - a.productTier
    || Number(!!a.chemDiffers) - Number(!!b.chemDiffers)
    || (b.freshness ?? 0) - (a.freshness ?? 0)
    || Number(!!b.keyAccount) - Number(!!a.keyAccount)
    || dTierScore(b.dTier) - dTierScore(a.dTier)
    || (b.fills ?? 0) - (a.fills ?? 0)
    || (b.lineRecency ?? 0) - (a.lineRecency ?? 0)
    // Soft keys: they order, they never remove.
    || (b.priceFit ?? 0) - (a.priceFit ?? 0)
    || (b.priceBasis ?? 0) - (a.priceBasis ?? 0)
    || (b.priceMargin ?? 0) - (a.priceMargin ?? 0)
    || (a.sizeGap ?? 0) - (b.sizeGap ?? 0)
    || Number(!!b.liveAsk) - Number(!!a.liveAsk)
    // Last, so two rows that tie on every key always sort the same way.
    || (a.id ?? "").localeCompare(b.id ?? "", "en");
}

/** "EUR 300 over ceiling" / "EUR 300 under ceiling": the price gap as a label, in euro. Null when either price is unknown. */
export function priceGapLabel(sellerEur: number | null, ceilingEur: number | null, what = "ceiling"): string | null {
  if (sellerEur == null || ceilingEur == null || !Number.isFinite(sellerEur) || !Number.isFinite(ceilingEur)) { return null; }
  const gap = Math.round(sellerEur - ceilingEur);
  if (gap === 0) { return `At ${what}`; }
  return `EUR ${Math.abs(gap).toLocaleString("en-GB")} ${gap > 0 ? "over" : "under"} ${what}`;
}

/** How a line is named wherever a match is shown. A researched want is never presented as the buyer's own ask. */
export function freshnessLabel(line: FreshnessLine & { lastSeen: string }, asOf: string): string {
  if (!isStatedKind(line.kind)) { return RESEARCHED_LABEL; }
  const level = freshnessOf(line, asOf);
  if (level === FRESHNESS.open) { return "Open ask"; }
  if (level === FRESHNESS.standingConfirmed) { return "Standing, confirmed within 3 months"; }
  if (level === FRESHNESS.standingOlder) { return "Standing, not confirmed for 3 months"; }
  if (level === FRESHNESS.savedSearch) { return "Saved search"; }
  return "Asked before";
}
