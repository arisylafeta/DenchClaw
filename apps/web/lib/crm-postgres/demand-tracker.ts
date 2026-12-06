import "server-only";

// The Demand page and Relay's want look-ups: every open buyer want (one-off and bulk), the matches saved for it, and a
// fresh check that re-runs the request's Matches ranking and records what is new and what has gone (migration 142).
// Reading is free; a check runs the same rules the Matches tab runs, no model.
import { queryPg } from "../postgres";
import type { MatchRow } from "../matches-types";
import { demandMatchesV2 } from "./demand-matches-v2";

export type WantLane = "one_off" | "bulk";
export type WantStage = "New" | "Answered" | "Quoted" | "Won" | "Lost" | string;

export type Want = {
  id: string;
  ref: string | null;
  lane: WantLane;
  buyer: string | null;
  email: string | null;
  wants: string;
  quantity: string | null;
  budget: string | null;
  location: string | null;
  source: string | null;
  asked_on: string | null;
  owner: string | null;
  next_action: string | null;
  stage: WantStage;
  /** "us": we owe the buyer a reply since `waiting_since`; "them": we answered and wait on them. */
  waiting_on: "us" | "them" | null;
  waiting_since: string | null;
  matches: { live: number; best: string | null; covers: number | null; needed: number | null };
  checked_at: string | null;
};

export type SavedMatch = {
  key: string;
  kind: string;
  label: string;
  detail: string | null;
  fit: string | null;
  covers: number | null;
  needed: number | null;
  price: string | null;
  status: "suggested" | "offered" | "declined" | "bought" | "gone";
  rank: number | null;
  first_seen: string;
  /** Found by the check that just ran, not before. */
  is_new?: boolean;
};

export type MatchCheck = { checked_at: string | null; found: number; added: number; gone: number; matches: SavedMatch[] };

const SYMBOL: Record<string, string> = { EUR: "€", GBP: "£", USD: "$" };

/** "€4,000" for a pack price, "€20 / kWh" for a per-kWh one; null when no price was stated. */
export function budgetLabel(price: number | null, currency: string | null, unit: string | null): string | null {
  if (price == null || !Number.isFinite(price) || price <= 0) return null;
  const amount = `${SYMBOL[currency ?? ""] ?? (currency ? `${currency} ` : "")}${price.toLocaleString("en-GB", { maximumFractionDigits: price < 10 ? 2 : 0 })}`;
  if (unit === "kWh") return `${amount} / kWh`;
  if (unit === "cell") return `${amount} / cell`;
  return amount;
}

/** The stage a one-off want shows: five words. A bulk want keeps the deal stage Bulk Trades shows. */
export function wantStage(stage: string | null, status: string, lane: WantLane, replied: boolean): WantStage {
  if (status === "closed") return stage === "Paid" || stage === "Delivered" ? "Won" : "Lost";
  if (lane === "bulk") return stage ?? "New";
  if (stage === "Paid" || stage === "Delivered") return "Won";
  if (stage === "Offered" || stage === "Negotiating" || stage === "Agreed") return "Quoted";
  return replied ? "Answered" : "New";
}

type WantRow = {
  id: string; ref: string | null; lane: string | null; party: string | null; email: string | null; summary: string;
  quantity: string | null; location: string | null; source_label: string | null; source_kind: string | null;
  observed_on: string | null; status: string; stage: string | null; next_action: string | null; owner: string | null;
  waiting_on: string | null; waiting_since: string | null; max_price: string | null; price_currency: string | null;
  price_unit: string | null; last_reply: string | null; live: number; best: string | null; covers: number | null;
  needed: number | null; checked_at: string | null;
};

// One pass over outbound mail for every open want's address: the last personal reply we sent them. Postmark receipts
// are not in mail_message, so an automatic "we've got your request" never counts as an answer.
const WANTS_SQL = `
  with open_wants as (
    select l.* from crm_bulk_listings l
    where l.kind = 'demand' and l.status in ('open', 'qualifying') and ($1::text = 'all' or coalesce(l.lane, 'bulk') = $1)
  ), replies as (
    select lower(e) as email, max(m.sent_at) as last_reply
    from mail_message m cross join lateral unnest(m.to_emails) e
    where m.direction = 'outbound' and m.sent_at is not null
      and lower(e) in (select lower(email) from open_wants where email is not null)
    group by 1
  )
  select w.id, w.ref, w.lane, w.party, w.email, w.summary, w.quantity, w.location, w.source_label, w.source_kind,
    to_char(w.observed_on, 'YYYY-MM-DD') as observed_on, w.status, bulk_listing_stage(w.id) as stage, w.next_action,
    w.context->>'owner' as owner, w.waiting_on, to_char(w.waiting_since, 'YYYY-MM-DD') as waiting_since,
    w.spec->>'max_price' as max_price, w.spec->>'price_currency' as price_currency, w.spec->>'price_unit' as price_unit,
    case when r.last_reply >= coalesce(w.observed_on, w.created_at::date) then to_char(r.last_reply, 'YYYY-MM-DD') end as last_reply,
    coalesce(m.live, 0)::int as live, m.best, m.covers, m.needed, run.checked_at::text as checked_at
  from open_wants w
  left join replies r on r.email = lower(w.email)
  left join lateral (
    select count(*) as live, (array_agg(label order by rank nulls last, first_seen))[1] as best,
      max(covers) as covers, max(needed) as needed
    from crm_demand_matches where demand_id = w.id and status <> 'gone'
  ) m on true
  left join crm_demand_match_runs run on run.demand_id = w.id`;

export function toWant(row: WantRow): Want {
  const lane: WantLane = row.lane === "one_off" ? "one_off" : "bulk";
  const replied = !!row.last_reply;
  let waitingOn: Want["waiting_on"] = row.waiting_on === "us" || row.waiting_on === "them" ? row.waiting_on : null;
  let waitingSince = row.waiting_since;
  if (!waitingOn && row.status !== "closed") {
    // Nobody set it by hand: a want with no personal reply since it was asked is waiting on us.
    waitingOn = replied ? "them" : "us";
    waitingSince = replied ? row.last_reply : row.observed_on;
  }
  const price = row.max_price == null ? null : Number(row.max_price);
  return {
    id: row.id, ref: row.ref, lane, buyer: row.party, email: row.email, wants: row.summary, quantity: row.quantity,
    budget: budgetLabel(price, row.price_currency, row.price_unit), location: row.location,
    source: row.source_label ?? row.source_kind, asked_on: row.observed_on, owner: row.owner, next_action: row.next_action,
    stage: wantStage(row.stage, row.status, lane, replied), waiting_on: waitingOn, waiting_since: waitingSince,
    matches: { live: row.live, best: row.best, covers: row.covers, needed: row.needed }, checked_at: row.checked_at,
  };
}

/** Open wants, longest waiting on us first, then the rest by how recently they were asked. */
export function sortWants(wants: Want[]): Want[] {
  const since = (w: Want) => w.waiting_since ?? w.asked_on ?? "9999";
  return [...wants].sort((a, b) => {
    const us = (w: Want) => (w.waiting_on === "us" ? 0 : 1);
    if (us(a) !== us(b)) return us(a) - us(b);
    if (us(a) === 0) return since(a).localeCompare(since(b));
    return (b.asked_on ?? "").localeCompare(a.asked_on ?? "");
  });
}

export async function listWants(lane: WantLane | "all" = "all"): Promise<Want[]> {
  return sortWants((await queryPg<WantRow>(WANTS_SQL, [lane])).map(toWant));
}

/** One want by its id or its W- code. */
export async function findWant(idOrRef: string): Promise<Want | null> {
  const key = idOrRef.trim();
  const rows = await queryPg<WantRow>(
    `${WANTS_SQL.replace("where l.kind = 'demand' and l.status in ('open', 'qualifying')", "where l.kind = 'demand'")}
     where w.id = $2 or upper(w.ref) = upper($2)`, ["all", key]);
  return rows[0] ? toWant(rows[0]) : null;
}

/**
 * The matches saved for a want: live ones best first, then any that went in the last 14 days. With `since` (a check's
 * start), a match first found from then on is marked new.
 */
export async function savedMatches(demandId: string, since: string | null = null): Promise<MatchCheck> {
  const [run] = await queryPg<{ checked_at: string; found: number; added: number; gone: number }>(
    "select checked_at::text, found, added, gone from crm_demand_match_runs where demand_id = $1", [demandId]);
  const matches = await queryPg<SavedMatch>(
    `select match_key as key, item_kind as kind, label, detail, fit, covers, needed, price, status, rank, first_seen::text,
       ($2::timestamptz is not null and first_seen >= $2::timestamptz and status <> 'gone') as is_new
     from crm_demand_matches
     where demand_id = $1 and (status <> 'gone' or gone_at > now() - interval '14 days')
     order by (status = 'gone'), rank nulls last, first_seen`, [demandId, since]);
  return { checked_at: run?.checked_at ?? null, found: run?.found ?? matches.filter((m) => m.status !== "gone").length,
    added: run?.added ?? 0, gone: run?.gone ?? 0, matches };
}

/** What we save from one ranked Matches row. */
export function savedFromRow(row: MatchRow, rank: number, needed: number | null) {
  const kind = row.key.startsWith("group:") ? "group" : row.key.split(":")[0];
  const units = row.group?.units?.length ?? null;
  return {
    key: row.key, kind: ["listing", "stock", "trade", "supply", "group"].includes(kind) ? kind : "listing",
    label: (row.holds ?? row.name).slice(0, 300), detail: (row.source ?? row.detail ?? null)?.slice(0, 300) ?? null,
    fit: row.reason.slice(0, 300), covers: units, needed, price: row.price, rank,
    status: (row.offer ? "offered" : "suggested") as SavedMatch["status"],
  };
}

/** How many matches a check keeps per want. */
export const KEEP = 5;

/**
 * A fresh check: the request's Matches ranking now, saved. The best KEEP are added or refreshed (an earlier offered,
 * declined or bought status stays). A saved match the ranking no longer returns at all (sold, gone from the feed, ruled
 * out) is marked gone; one that only slipped below the best KEEP stays as it was. Null when the want does not exist.
 */
export async function checkWant(demandId: string): Promise<MatchCheck | null> {
  const result = await demandMatchesV2(demandId);
  if (!result) return null;
  const needed = result.coverage?.need ?? null;
  const rows = result.rows.slice(0, KEEP).map((row, index) => savedFromRow(row, index + 1, needed));
  const [start] = await queryPg<{ at: string }>("select now()::text as at");
  for (const row of rows) {
    await queryPg(
      `insert into crm_demand_matches (demand_id, match_key, item_kind, label, detail, fit, covers, needed, price, rank, status)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
       on conflict (demand_id, match_key) do update set label = excluded.label, detail = excluded.detail, fit = excluded.fit,
         covers = excluded.covers, needed = excluded.needed, price = excluded.price, rank = excluded.rank, last_seen = now(),
         gone_at = null,
         status = case when crm_demand_matches.status in ('offered', 'declined', 'bought') then crm_demand_matches.status
                       when excluded.status = 'offered' then 'offered' else 'suggested' end`,
      [demandId, row.key, row.kind, row.label, row.detail, row.fit, row.covers, row.needed, row.price, row.rank, row.status]);
  }
  const gone = await queryPg<{ match_key: string }>(
    `update crm_demand_matches set status = 'gone', gone_at = now()
     where demand_id = $1 and status not in ('gone', 'bought') and not (match_key = any($2::text[]))
     returning match_key`, [demandId, result.rows.map((row) => row.key)]);
  const [{ added }] = await queryPg<{ added: number }>(
    "select count(*)::int as added from crm_demand_matches where demand_id = $1 and first_seen >= $2::timestamptz",
    [demandId, start.at]);
  await queryPg(
    `insert into crm_demand_match_runs (demand_id, checked_at, found, added, gone) values ($1, now(), $2, $3, $4)
     on conflict (demand_id) do update set checked_at = now(), found = excluded.found, added = excluded.added, gone = excluded.gone`,
    [demandId, rows.length, added, gone.length]);
  return savedMatches(demandId, start.at);
}
