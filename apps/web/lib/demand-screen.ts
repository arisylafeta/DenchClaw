// Demand v2 on screen: the shapes, grouping, ordering and filters the Demand page and the company page share.
// Pure functions only (no database), so a component can import them. The reading lives in crm-postgres/demand-screen.ts.

export type DemandView = "open" | "repeat" | "history";
export type LineSize = "bulk" | "small" | "unknown";
export type LineStatus = "open" | "filled" | "not_filled";
export const OWNERS = ["Alex", "Ari", "Sean"] as const;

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
  source: string | null;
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
  /** Where the line came from. Null on a database without the source columns. */
  basis: "stated" | "researched" | "inferred" | null;
  channel: string | null;
  channel_detail: string | null;
  evidence_url: string | null;
  evidence_quote: string | null;
  evidence_checked_on: string | null;
  /** One short label, built in SQL: "Email: a@b.com", "Website form". */
  source_label: string | null;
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

/** "100 of 150 packs left" for a part-filled line, else the buyer's own quantity words. */
export function quantityLabel(line: Pick<DemandLine, "quantity" | "qty_unit" | "qty_total" | "remaining_qty" | "filled_qty">): string {
  const unit = line.qty_unit ? ` ${line.qty_unit}` : "";
  if (line.remaining_qty != null && line.qty_total != null && (line.filled_qty ?? 0) > 0) return `${line.remaining_qty} of ${line.qty_total}${unit} left`;
  return line.quantity ? `Qty ${line.quantity}` : "Qty not stated";
}

const DAY = 864e5;
const dayNumber = (iso: string, today: Date) => Math.round((Date.parse(`${today.toISOString().slice(0, 10)}T00:00:00Z`) - Date.parse(`${iso.slice(0, 10)}T00:00:00Z`)) / DAY);

/** A standing line is stale when the buyer last confirmed it more than 3 months ago, or never did. */
export function confirmedState(line: Pick<DemandLine, "last_confirmed_on" | "repeat">, today = new Date()): { text: string; stale: boolean; review: boolean } {
  const review = !line.repeat;
  if (!line.last_confirmed_on) return { text: "Never", stale: true, review };
  const months = dayNumber(line.last_confirmed_on, today) / 30.4;
  return { text: line.last_confirmed_on, stale: months > 3, review };
}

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

export type OpenFilters = { owner: string; persona: string; size: string };

export function filterOpen(lines: DemandLine[], f: OpenFilters): DemandLine[] {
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

/** The owner a signed-in address stands for, when it is one of the three. */
export function ownerFromEmail(email: string | null | undefined): (typeof OWNERS)[number] | null {
  const name = (email ?? "").split("@")[0].toLowerCase();
  return OWNERS.find((o) => o.toLowerCase() === name) ?? null;
}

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

/** A stated line with neither a link nor the buyer's words: a person should add the source. Never flagged when basis is unknown. */
export function lacksSource(line: Pick<DemandLine, "basis" | "evidence_url" | "evidence_quote">): boolean {
  return line.basis === "stated" && !line.evidence_url?.trim() && !line.evidence_quote?.trim();
}

/** The quiet source text under a line: "Researched" first when it is, then the label. */
export function sourceText(line: Pick<DemandLine, "basis" | "source_label" | "channel" | "evidence_checked_on">): string {
  const base = line.source_label ?? line.channel?.replace(/_/g, " ") ?? "";
  if (!isResearched(line as Pick<DemandLine, "basis">)) return base;
  const label = line.basis === "inferred" ? "Inferred" : "Researched";
  return [label, base.replace(/^(Researched|Inferred):\s*/i, ""), line.evidence_checked_on ? `checked ${line.evidence_checked_on}` : ""].filter(Boolean).join(" · ");
}
