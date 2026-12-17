// Demand v2 on screen: the shapes, grouping, ordering and filters the Demand page and the company page share.
// Pure functions only (no database), so a component can import them. The reading lives in crm-postgres/demand-screen.ts.

export type DemandView = "open" | "repeat" | "history";
export type LineSize = "bulk" | "small" | "unknown";
export type LineStatus = "open" | "filled" | "not_filled";
export const OWNERS = ["Alex", "Ari", "Sean"] as const;
/** The full sign-in address of each owner (the same three as ALLOWED_EMAILS in lib/auth.ts, which a page cannot import). */
export const OWNER_EMAILS: Record<string, (typeof OWNERS)[number]> = {
  "alex@rebattery.io": "Alex", "ari@rebattery.io": "Ari", "sean@rebattery.io": "Sean",
};

export type DemandLine = {
  id: string;
  ref: string | null;
  request_id: string | null;
  request_ref: string | null;
  line_no: number | null;
  buyer: string | null;
  company_id: string | null;
  persona: string | null;
  owner: string | null;
  email: string | null;
  location: string | null;
  /** The buyer's words for this line. */
  wants: string;
  /** What the buyer gave for the whole request, kept on the header. */
  total_quantity: string | null;
  batch_rule: string | null;
  price_rule: string | null;
  quantity: string | null;
  qty_unit: string | null;
  qty_total: number | null;
  /** Left to fill, when part of the line is paid; null while nothing is paid. */
  remaining_qty: number | null;
  filled_qty: number | null;
  size: LineSize;
  standing: boolean;
  repeat: boolean;
  /** "EUR 25 / kWh" and the volume per month, for standing lines. */
  ceiling: string | null;
  volume: string | null;
  asked_on: string | null;
  last_confirmed_on: string | null;
  last_offered_on: string | null;
  deals_paid: number;
  status: LineStatus;
  status_reason: string | null;
  filled_short: boolean;
  closed_on: string | null;
  stage: string;
  waiting_on: "us" | "them" | null;
  waiting_since: string | null;
  matches: { live: number; best: string | null; covers: number | null; needed: number | null };
  checked_at: string | null;
  /** Where the line came from, from demand_v. */
  basis: "stated" | "researched" | "inferred";
  channel: string | null;
  channel_detail: string | null;
  evidence_url: string | null;
  evidence_quote: string | null;
  evidence_checked_on: string | null;
  /** One short label, built in SQL (demand_v.source): "Email: a@b.com", "Website form". */
  source: string | null;
  /** demand_v.reconfirm_due: an open standing line whose buyer last spoke more than 3 months ago (SQL demand_reconfirm_after). */
  reconfirm_due: boolean;
  /** Product words (make, model, part numbers, kWh) for the History search. */
  search: string;
};

export type RequestGroup = {
  key: string;
  ref: string | null;
  buyer: string | null;
  owner: string | null;
  total_quantity: string | null;
  batch_rule: string | null;
  price_rule: string | null;
  lines: DemandLine[];
};

const NOT_FILLED_REASON: Record<string, string> = {
  no_supply: "No supply", price_gap: "Price gap", bought_elsewhere: "Bought elsewhere", lost_to_our_buyer: "Lost to another of our buyers",
  spec_changed: "Spec changed", no_reply: "No reply", no_longer_needed: "No longer needed", stopped_buying: "Stopped buying",
  not_a_fit: "Not a fit", lapsed: "Lapsed", duplicate: "Duplicate",
};

export const SIZE_LABEL: Record<LineSize, string> = { bulk: "Bulk", small: "Small", unknown: "Unknown" };
export const PERSONA_LABEL: Record<string, string> = {
  trader: "Trader", second_life_storage: "Second-life storage", ev_conversion: "EV conversion", pack_builder: "Pack builder",
  repair_refurb: "Repair and refurb", large_scale_storage: "Large-scale storage", other: "Other",
};

/** "Price gap", or the raw words with spaces when a reason is not on the fixed list. */
export function reasonLabel(reason: string | null): string {
  if (!reason) return "";
  return NOT_FILLED_REASON[reason] ?? reason.replace(/_/g, " ").replace(/^./, (c) => c.toUpperCase());
}

/** "Filled", "Filled, short", "Not filled". */
export function outcomeLabel(line: Pick<DemandLine, "status" | "filled_short">): string {
  if (line.status === "filled") return line.filled_short ? "Filled, short" : "Filled";
  return line.status === "not_filled" ? "Not filled" : "Open";
}

/** The calendar day in London ("2026-12-06"), whatever the machine's own zone: just after midnight in BST is still yesterday in UTC. */
export function londonDay(now = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London", year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
}

/** One date format on every demand screen: "12 Nov" this year (London's year), "11 Nov 2025" any other year. Impossible dates give "". */
export function formatDay(iso: string | null | undefined, today = new Date()): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso ?? "");
  if (!m) return "";
  const [year, monthNo, dayNo] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const month = MONTHS[monthNo - 1];
  if (!month) return "";
  // Date rolls 31 Feb over to March, so a date that does not survive the round trip does not exist.
  if (new Date(Date.UTC(year, monthNo - 1, dayNo)).getUTCDate() !== dayNo) return "";
  const day = `${dayNo} ${month}`;
  return year === Number(londonDay(today).slice(0, 4)) ? day : `${day} ${m[1]}`;
}
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

const same = (a: string | null | undefined, b: string | null | undefined) => (a ?? "").trim().toLowerCase() === (b ?? "").trim().toLowerCase();

/**
 * "100 of 150 packs left" for a part-filled line, else the buyer's own quantity words. Empty when the request header
 * already shows the same words (the header is its text parts: total, batch rule, price rule), or the line has none, so a quantity is said once.
 */
export function quantityLabel(
  line: Pick<DemandLine, "quantity" | "qty_unit" | "qty_total" | "remaining_qty" | "filled_qty">, header: (string | null)[] = [],
): string {
  const unit = line.qty_unit ? ` ${line.qty_unit}` : "";
  if (line.remaining_qty != null && line.qty_total != null && (line.filled_qty ?? 0) > 0) return `${line.remaining_qty} of ${line.qty_total}${unit} left`;
  const shown = header.filter((h): h is string => !!h?.trim());
  if (shown.length) return line.quantity && !shown.some((h) => same(line.quantity, h)) ? `Qty ${line.quantity}` : "";
  return line.quantity ? `Qty ${line.quantity}` : "Qty not stated";
}


/** Due for re-confirming (amber). The rule and its 3 months live in SQL (demand_v.reconfirm_due); the screen only reads it. */
export function isReconfirmDue(line: Pick<DemandLine, "reconfirm_due">): boolean {
  return line.reconfirm_due;
}

/** A standing line is stale when demand_v says it is due for re-confirming. `review`: no person has confirmed Repeat. */
export function confirmedState(line: Pick<DemandLine, "last_confirmed_on" | "repeat" | "reconfirm_due">, today = new Date()): { text: string; stale: boolean; review: boolean } {
  const review = !line.repeat;
  if (!line.last_confirmed_on) return { text: "Never", stale: isReconfirmDue(line), review };
  return { text: formatDay(line.last_confirmed_on, today), stale: isReconfirmDue(line), review };
}

/** The words for a Repeat line whose Repeat a person has not confirmed. */
export const REPEAT_UNCONFIRMED = "Repeat not confirmed";

/** The request header's text parts, in the order they show. */
export const headerParts = (g: Pick<RequestGroup, "total_quantity" | "batch_rule" | "price_rule">) => [g.total_quantity, g.batch_rule, g.price_rule];

/** Lines under their request, in the order the lines came. A request with no id (cannot happen after the backfill) stands alone. */
export function groupByRequest(lines: DemandLine[]): RequestGroup[] {
  const groups = new Map<string, RequestGroup>();
  for (const line of lines) {
    const key = line.request_id ?? `line:${line.id}`;
    let group = groups.get(key);
    if (!group) {
      group = { key, ref: line.request_ref ?? line.ref, buyer: line.buyer, owner: line.owner, total_quantity: line.total_quantity,
        batch_rule: line.batch_rule, price_rule: line.price_rule, lines: [] };
      groups.set(key, group);
    }
    group.lines.push(line);
  }
  for (const group of groups.values()) group.lines.sort((a, b) => (a.line_no ?? 0) - (b.line_no ?? 0));
  return [...groups.values()];
}

/** The longest wait on us in a group, as a sortable date; null when nothing waits on us. */
function waitingSince(group: RequestGroup): string | null {
  const dates = group.lines.filter((l) => l.waiting_on === "us").map((l) => l.waiting_since ?? l.asked_on ?? "9999");
  return dates.length ? dates.sort()[0] : null;
}

/** Waiting on us first (longest wait first), then the rest by how recently they were asked. */
export function sortGroups(groups: RequestGroup[]): RequestGroup[] {
  const asked = (g: RequestGroup) => g.lines.map((l) => l.asked_on ?? "").sort().at(-1) ?? "";
  return [...groups].sort((a, b) => {
    const wa = waitingSince(a);
    const wb = waitingSince(b);
    if (wa && wb) return wa.localeCompare(wb);
    if (wa || wb) return wa ? -1 : 1;
    return asked(b).localeCompare(asked(a));
  });
}

export type LineFilters = { owner: string; persona: string; size: string };

/** Owner, persona and size, for every view: the tab counts, the cards and the table all read through this. */
export function filterLines(lines: DemandLine[], f: LineFilters): DemandLine[] {
  return lines.filter((l) => (f.owner === "all" || l.owner === f.owner) && (f.persona === "all" || (l.persona ?? "none") === f.persona)
    && (f.size === "all" || l.size === f.size));
}

/** "leaf 40 kwh" finds "Nissan Leaf 40kWh": spaces before kWh are dropped on both sides. */
const normal = (s: string) => s.toLowerCase().replace(/(\d)\s+(kwh|mwh)\b/g, "$1$2");

export function matchesQuery(line: DemandLine, query: string): boolean {
  const words = normal(query).split(/\s+/).filter(Boolean);
  if (!words.length) return true;
  const hay = normal(`${line.ref ?? ""} ${line.request_ref ?? ""} ${line.buyer ?? ""} ${line.email ?? ""} ${line.wants} ${line.search}`);
  return words.every((w) => hay.includes(w));
}

/** The owner a signed-in address stands for: the full address must be one of the three, so alex@othercompany.com is nobody. */
export function ownerFromEmail(email: string | null | undefined): (typeof OWNERS)[number] | null {
  return OWNER_EMAILS[(email ?? "").trim().toLowerCase()] ?? null;
}

/** Open and Repeat are a person's work lists, so they start on the signed-in person. History is searched, and most closed lines have no owner, so it starts on everyone. */
export function defaultOwner(view: DemandView, me: string | null): string {
  return view === "history" ? "all" : me ?? "all";
}

export type DemandViews = Record<DemandView, DemandLine[]>;

export type CompanyStrip = {
  persona: string | null;
  buys: string[];
  open_requests: number;
  repeat_lines: number;
  deals_paid: number;
  last_contact_on: string | null;
};

/** What the company page's Demand panel lists: open, then repeat, then only a count for closed lines. */
export function splitForCompany(lines: DemandLine[]): { open: RequestGroup[]; repeat: DemandLine[]; history: number } {
  const open = lines.filter((l) => l.status === "open" && !l.standing);
  return {
    open: sortGroups(groupByRequest(open)),
    repeat: lines.filter((l) => l.status === "open" && l.standing),
    history: lines.filter((l) => l.status !== "open").length,
  };
}

/** Researched or inferred: not something the buyer told us. */
export const isResearched = (line: Pick<DemandLine, "basis">): boolean => line.basis === "researched" || line.basis === "inferred";

/** Nothing to show where the request came from: no link and no words (the backfill's no_evidence rule). */
export function lacksSource(line: Pick<DemandLine, "evidence_url" | "evidence_quote">): boolean {
  return !line.evidence_url?.trim() && !line.evidence_quote?.trim();
}

/** The quiet source text under a line: demand_v.source, with the date checked when it was researched. */
export function sourceText(line: Pick<DemandLine, "basis" | "source" | "evidence_checked_on">, today = new Date()): string {
  const checked = isResearched(line) && line.evidence_checked_on ? `checked ${formatDay(line.evidence_checked_on, today)}` : "";
  return [line.source, checked].filter(Boolean).join(" · ");
}
