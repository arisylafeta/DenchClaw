import "server-only";

// Demand v2 on screen: product lines from demand_v, with the waiting-on-us state the Demand page already worked out
// (mail, one pass), grouped by request in the page. Read only: nothing here writes.
import { queryPg } from "../postgres";
import type { CompanyStrip, DemandLine, DemandView, DemandViews, LineSize, LineStatus } from "../demand-screen";
import { budgetLabel, toWant, wantsSql, type WantRow } from "./demand-tracker";

type LineRow = WantRow & {
  reconfirm_due: boolean | null;
  request_id: string | null; request_ref: string | null; line_no: number | null; company_id: string | null; persona: string | null;
  buyer_name: string | null; owner_v: string | null; total_quantity: string | null; batch_rule: string | null; price_rule: string | null;
  quantity_text: string | null; qty_unit: string | null; qty_total: string | null; remaining_qty: string | null; filled_qty: string | null;
  size: string; standing: boolean; repeat: boolean; price_ceiling: string | null; price_currency: string | null;
  price_unit_v: string | null; volume: string | null; volume_unit: string | null; asked: string | null; confirmed: string | null;
  offered: string | null; deals_paid: number; demand_status: string; reason: string | null; filled_short: boolean;
  closed_on: string | null; search: string;
  basis: DemandLine["basis"]; channel: string | null; channel_detail: string | null; evidence_url: string | null;
  evidence_quote: string | null; evidence_checked_on: string | null; source_v: string | null;
};

const BASE_SELECT = `,
    dv.request_id, dv.request_ref, dv.line_no, dv.company_id, co.persona, dv.buyer as buyer_name, dv.owner as owner_v,
    dv.total_quantity, dv.batch_rule, dv.price_rule, dv.quantity_text, dv.qty_unit,
    coalesce(dv.qty_max, dv.qty_min)::text as qty_total, dv.remaining_qty::text, dv.filled_qty::text,
    dv.size, dv.standing, dv.repeat, dv.price_ceiling::text, dv.price_currency, dv.price_unit as price_unit_v,
    dv.volume_per_month as volume, dv.volume_unit, to_char(dv.asked_on, 'YYYY-MM-DD') as asked,
    to_char(dv.last_confirmed_on, 'YYYY-MM-DD') as confirmed, to_char(dv.last_offered_on, 'YYYY-MM-DD') as offered, dv.reconfirm_due,
    dv.deals_paid, dv.demand_status, dv.demand_status_reason as reason, coalesce(dv.filled_short, false) as filled_short,
    to_char(dv.updated_at, 'YYYY-MM-DD') as closed_on,
    concat_ws(' ', dv.makes::text, dv.models::text, dv.part_numbers::text, dv.kwh_min, dv.kwh_max, dv.product_family, dv.generation) as search,
    dv.basis, dv.channel, dv.channel_detail, dv.evidence_url, dv.evidence_quote,
    to_char(dv.evidence_checked_on, 'YYYY-MM-DD') as evidence_checked_on, dv.source as source_v`;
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
    location: row.location, wants: row.summary, total_quantity: row.total_quantity,
    batch_rule: row.batch_rule, price_rule: row.price_rule, quantity: row.quantity_text, qty_unit: row.qty_unit,
    qty_total: num(row.qty_total), remaining_qty: num(row.remaining_qty), filled_qty: num(row.filled_qty),
    size: (["bulk", "small"].includes(row.size) ? row.size : "unknown") as LineSize, standing: row.standing, repeat: row.repeat,
    ceiling: budgetLabel(num(row.price_ceiling), row.price_currency, row.price_unit_v), volume,
    asked_on: row.asked, last_confirmed_on: row.confirmed, last_offered_on: row.offered, deals_paid: row.deals_paid, reconfirm_due: row.reconfirm_due === true,
    status: row.demand_status as LineStatus, status_reason: row.reason, filled_short: row.filled_short, closed_on: row.closed_on,
    stage: want.stage, waiting_on: want.waiting_on, waiting_since: want.waiting_since, matches: want.matches,
    checked_at: want.checked_at, search: row.search ?? "",
    basis: row.basis,
    channel: row.channel, channel_detail: row.channel_detail, evidence_url: row.evidence_url, evidence_quote: row.evidence_quote,
    evidence_checked_on: row.evidence_checked_on, source: row.source_v,
  };
}

const STANDING = "l.id in (select id from demand_v where standing)";
// Open is where waiting-on-us shows, so only Open pays for the mail pass. Repeat and History do not read it.
const VIEW_SQL: Record<DemandView, { filter: string; mail: boolean }> = {
  open: { filter: `l.kind = 'demand' and l.demand_status = 'open' and not (${STANDING})`, mail: true },
  repeat: { filter: `l.kind = 'demand' and l.demand_status = 'open' and ${STANDING}`, mail: false },
  history: { filter: "l.kind = 'demand' and l.demand_status in ('filled', 'not_filled')", mail: false },
};

/** Lines for one view. Archived rows never appear. Open leaves out standing lines; Repeat is only standing ones. */
export async function listDemandLines(view: DemandView): Promise<DemandLine[]> {
  const { filter, mail } = VIEW_SQL[view];
  const rows = await queryPg<LineRow>(wantsSql(filter, BASE_SELECT, EXTRA_JOIN, mail));
  // Without the mail pass toWant would call every line "waiting on us"; say nothing instead.
  const lines = rows.map(toLine).map((l) => (mail ? l : { ...l, waiting_on: null, waiting_since: null }));
  if (view === "repeat") return lines.sort((a, b) => (a.buyer ?? "").localeCompare(b.buyer ?? ""));
  if (view === "history") return lines.sort((a, b) => (b.closed_on ?? "").localeCompare(a.closed_on ?? ""));
  return lines;
}

/** All three views in one call, for the page's first load. */
export async function listAllDemandLines(): Promise<DemandViews> {
  const [open, repeat, history] = await Promise.all([listDemandLines("open"), listDemandLines("repeat"), listDemandLines("history")]);
  return { open, repeat, history };
}

/** Every non-archived line of one company, for its page. */
export async function companyDemandLines(companyId: string): Promise<DemandLine[]> {
  const rows = await queryPg<LineRow>(
    wantsSql("l.kind = 'demand' and l.demand_status in ('open', 'filled', 'not_filled') and l.company_id = $1", BASE_SELECT, EXTRA_JOIN),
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
