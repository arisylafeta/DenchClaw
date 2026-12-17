import "server-only";

// Demand v2 on screen: product lines from demand_v, with the waiting-on-us state the Demand page already worked out
// (mail, one pass), grouped by request in the page. Read only: nothing here writes.
import { queryPg } from "../postgres";
import type { CompanyStrip, DemandLine, DemandView, LineSize, LineStatus } from "../demand-screen";
import { budgetLabel, toWant, wantsSql, type WantRow } from "./demand-tracker";

type LineRow = WantRow & {
  request_id: string | null; request_ref: string | null; line_no: number | null; company_id: string | null; persona: string | null;
  buyer_name: string | null; owner_v: string | null; total_quantity: string | null; batch_rule: string | null; price_rule: string | null;
  quantity_text: string | null; qty_unit: string | null; qty_total: string | null; remaining_qty: string | null; filled_qty: string | null;
  size: string; standing: boolean; repeat: boolean; price_ceiling: string | null; price_currency: string | null;
  price_unit_v: string | null; volume: string | null; volume_unit: string | null; asked: string | null; confirmed: string | null;
  offered: string | null; deals_paid: number; demand_status: string; reason: string | null; filled_short: boolean;
  closed_on: string | null; search: string;
  basis: string | null; channel: string | null; channel_detail: string | null; evidence_url: string | null;
  evidence_quote: string | null; evidence_checked_on: string | null; source_label_v: string | null;
};

const BASE_SELECT = `,
    dv.request_id, dv.request_ref, dv.line_no, dv.company_id, co.persona, dv.buyer as buyer_name, dv.owner as owner_v,
    dv.total_quantity, dv.batch_rule, dv.price_rule, dv.quantity_text, dv.qty_unit,
    coalesce(dv.qty_max, dv.qty_min)::text as qty_total, dv.remaining_qty::text, dv.filled_qty::text,
    dv.size, dv.standing, dv.repeat, dv.price_ceiling::text, dv.price_currency, dv.price_unit as price_unit_v,
    dv.volume_per_month as volume, dv.volume_unit, to_char(dv.asked_on, 'YYYY-MM-DD') as asked,
    to_char(dv.last_confirmed_on, 'YYYY-MM-DD') as confirmed, to_char(dv.last_offered_on, 'YYYY-MM-DD') as offered,
    dv.deals_paid, dv.demand_status, dv.demand_status_reason as reason, coalesce(dv.filled_short, false) as filled_short,
    to_char(dv.updated_at, 'YYYY-MM-DD') as closed_on,
    concat_ws(' ', dv.makes::text, dv.models::text, dv.part_numbers::text, dv.kwh_min, dv.kwh_max, dv.product_family, dv.generation) as search`;
// The source columns arrive with a later change to demand_v. Until a database has them they read as null, so the page
// still loads and shows no source marker at all.
const SOURCE_COLUMNS = ["basis", "channel", "channel_detail", "evidence_url", "evidence_quote", "evidence_checked_on", "source_label"] as const;
let sourceSelect: string | null = null;

async function extraSelect(): Promise<string> {
  if (sourceSelect != null) return BASE_SELECT + sourceSelect;
  const have = new Set((await queryPg<{ column_name: string }>(
    "select column_name from information_schema.columns where table_name = 'demand_v' and table_schema = current_schema()")).map((r) => r.column_name));
  // The short label is `source` on the data branch's latest head, `source_label` in earlier drafts: take either.
  const col = (name: (typeof SOURCE_COLUMNS)[number]) => {
    const alias = name === "source_label" ? "source_label_v" : name;
    if (name === "source_label" && have.has("source")) return "dv.source::text as source_label_v";
    if (!have.has(name)) return `null::text as ${alias}`;
    return name === "evidence_checked_on" ? `to_char(dv.${name}, 'YYYY-MM-DD') as ${alias}` : `dv.${name}::text as ${alias}`;
  };
  const built = `,\n    ${SOURCE_COLUMNS.map(col).join(", ")}`;
  if (SOURCE_COLUMNS.every((n) => have.has(n))) sourceSelect = built; // cache only once complete, so a migration is picked up
  return BASE_SELECT + built;
}

const EXTRA_JOIN = `
  join demand_v dv on dv.id = w.id
  left join crm_companies co on co.id = dv.company_id`;

const num = (s: string | null) => (s == null || !Number.isFinite(Number(s)) ? null : Number(s));

export function toLine(row: LineRow): DemandLine {
  const want = toWant(row);
  const volume = row.volume ? `${row.volume}${row.volume_unit ? ` ${row.volume_unit}` : ""} / month` : null;
  return {
    id: row.id, ref: row.ref, request_id: row.request_id, request_ref: row.request_ref, line_no: row.line_no,
    buyer: row.buyer_name ?? row.party, company_id: row.company_id, persona: row.persona, owner: row.owner_v, email: row.email,
    source: want.source, location: row.location, wants: row.summary, total_quantity: row.total_quantity,
    batch_rule: row.batch_rule, price_rule: row.price_rule, quantity: row.quantity_text, qty_unit: row.qty_unit,
    qty_total: num(row.qty_total), remaining_qty: num(row.remaining_qty), filled_qty: num(row.filled_qty),
    size: (["bulk", "small"].includes(row.size) ? row.size : "unknown") as LineSize, standing: row.standing, repeat: row.repeat,
    ceiling: budgetLabel(num(row.price_ceiling), row.price_currency, row.price_unit_v), volume,
    asked_on: row.asked, last_confirmed_on: row.confirmed, last_offered_on: row.offered, deals_paid: row.deals_paid,
    status: row.demand_status as LineStatus, status_reason: row.reason, filled_short: row.filled_short, closed_on: row.closed_on,
    stage: want.stage, waiting_on: want.waiting_on, waiting_since: want.waiting_since, matches: want.matches,
    checked_at: want.checked_at, search: row.search ?? "",
    basis: row.basis === "stated" || row.basis === "researched" || row.basis === "inferred" ? row.basis : null,
    channel: row.channel, channel_detail: row.channel_detail, evidence_url: row.evidence_url, evidence_quote: row.evidence_quote,
    evidence_checked_on: row.evidence_checked_on, source_label: row.source_label_v,
  };
}

const STATUSES: Record<DemandView, string[]> = { open: ["open"], repeat: ["open"], history: ["filled", "not_filled"] };

/** Lines for one view. Archived rows never appear. Open leaves out standing lines; Repeat is only standing ones. */
export async function listDemandLines(view: DemandView): Promise<DemandLine[]> {
  const rows = await queryPg<LineRow>(
    wantsSql("l.kind = 'demand' and l.demand_status = any($1::text[])", await extraSelect(), EXTRA_JOIN), [STATUSES[view]]);
  const lines = rows.map(toLine);
  if (view === "open") return lines.filter((l) => !l.standing);
  if (view === "repeat") return lines.filter((l) => l.standing).sort((a, b) => (a.buyer ?? "").localeCompare(b.buyer ?? ""));
  return lines.sort((a, b) => (b.closed_on ?? "").localeCompare(a.closed_on ?? ""));
}

/** Every non-archived line of one company, for its page. */
export async function companyDemandLines(companyId: string): Promise<DemandLine[]> {
  const rows = await queryPg<LineRow>(
    wantsSql("l.kind = 'demand' and l.demand_status in ('open', 'filled', 'not_filled') and l.company_id = $1", await extraSelect(), EXTRA_JOIN),
    [companyId]);
  return rows.map(toLine);
}

type StripRow = {
  persona: string | null; buys: string[] | null; open_requests: number; repeat_lines: number; deals_paid: number; last_contact_on: string | null;
};

/** The company strip, all computed in company_summary_v. Null when the company does not exist. */
export async function companyStrip(companyId: string): Promise<CompanyStrip | null> {
  const [row] = await queryPg<StripRow>(
    `select persona, buys, open_requests::int, repeat_lines::int, deals_paid::int, to_char(last_contact_on, 'YYYY-MM-DD') as last_contact_on
     from company_summary_v where id = $1`, [companyId]);
  return row ? { persona: row.persona, buys: row.buys ?? [], open_requests: row.open_requests, repeat_lines: row.repeat_lines,
    deals_paid: row.deals_paid, last_contact_on: row.last_contact_on } : null;
}
