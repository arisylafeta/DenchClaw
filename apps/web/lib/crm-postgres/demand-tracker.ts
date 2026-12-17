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

export type WantRow = {
  id: string; ref: string | null; lane: string | null; party: string | null; email: string | null; summary: string;
  quantity: string | null; location: string | null; source_label: string | null; source_kind: string | null;
  observed_on: string | null; status: string; stage: string | null; next_action: string | null; owner: string | null;
  waiting_on: string | null; waiting_since: string | null; max_price: string | null; price_currency: string | null;
  price_unit: string | null; last_reply: string | null; last_heard: string | null; live: number; best: string | null;
  covers: number | null; needed: number | null; checked_at: string | null;
};

// One pass over mail for every open want's address (the want's own, else its person's): the last personal email we sent
// them and the last one they sent us. Postmark receipts are not in mail_message, so an automatic "we've got your
// request" never counts as an answer.
export const WANTS_FILTER = "l.kind = 'demand' and l.status in ('open', 'qualifying') and ($1::text = 'all' or coalesce(l.lane, 'bulk') = $1)";

/** The wants query over the rows `filter` keeps (a condition on `l`), with extra select terms and joins for callers that add to it. `mail` false skips the mail pass (waiting-on-us is then guessed, so callers that skip it must not show it). */
export function wantsSql(filter: string, extraSelect = "", extraJoin = "", mail = true): string {
  return `
  with open_wants as (
    select l.*, lower(coalesce(nullif(trim(l.email), ''), p.email)) as reach
    from crm_bulk_listings l left join crm_people p on p.id = l.person_id
    where ${filter}
  ), sent as (
    select lower(e) as email, max(m.sent_at) as last_reply
    from mail_message m cross join lateral unnest(m.to_emails) e
    where m.direction = 'outbound' and m.sent_at is not null
      and lower(e) in (select reach from open_wants where reach is not null and ${mail})
    group by 1
  ), heard as (
    select lower(m.from_email) as email, max(coalesce(m.sent_at, m.created_at)) as last_heard
    from mail_message m
    where m.direction = 'inbound' and lower(m.from_email) in (select reach from open_wants where reach is not null and ${mail})
    group by 1
  )
  select w.id, w.ref, w.lane, w.party, coalesce(w.email, w.reach) as email, w.summary, w.quantity, w.location, w.source_label, w.source_kind,
    to_char(w.observed_on, 'YYYY-MM-DD') as observed_on, w.status, bulk_listing_stage(w.id) as stage, w.next_action,
    w.context->>'owner' as owner, w.waiting_on, to_char(w.waiting_since, 'YYYY-MM-DD') as waiting_since,
    w.spec->>'max_price' as max_price, w.spec->>'price_currency' as price_currency, w.spec->>'price_unit' as price_unit,
    case when r.last_reply >= coalesce(w.observed_on, w.created_at::date) then to_char(r.last_reply, 'YYYY-MM-DD') end as last_reply,
    case when h.last_heard > r.last_reply then to_char(h.last_heard, 'YYYY-MM-DD') end as last_heard,
    coalesce(m.live, 0)::int as live, m.best, m.covers, m.needed, run.checked_at::text as checked_at${extraSelect}
  from open_wants w
  left join sent r on r.email = w.reach
  left join heard h on h.email = w.reach
  left join lateral (
    select count(*) as live, (array_agg(label order by rank nulls last, first_seen))[1] as best,
      max(covers) as covers, max(needed) as needed
    from crm_demand_matches where demand_id = w.id and status <> 'gone'
  ) m on true
  left join crm_demand_match_runs run on run.demand_id = w.id${extraJoin}`;
}

const WANTS_SQL = wantsSql(WANTS_FILTER);

export function toWant(row: WantRow): Want {
  const lane: WantLane = row.lane === "one_off" ? "one_off" : "bulk";
  const replied = !!row.last_reply;
  let waitingOn: Want["waiting_on"] = row.waiting_on === "us" || row.waiting_on === "them" ? row.waiting_on : null;
  let waitingSince = row.waiting_since;
  if (!waitingOn && row.status !== "closed") {
    // Nobody set it by hand. No personal reply since it was asked: on us since the ask. They wrote after our last
    // reply: on us since then. Otherwise we answered last: on them.
    if (!replied) { waitingOn = "us"; waitingSince = row.observed_on; }
    else if (row.last_heard) { waitingOn = "us"; waitingSince = row.last_heard; }
    else { waitingOn = "them"; waitingSince = row.last_reply; }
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

export type WantNews = { ref: string | null; buyer: string | null; wants: string; items: string[] };
export type BatchCheck = { checked: number; left: number; new_stock: WantNews[]; errors: string[] };

/**
 * The background matcher (scheduled, no model): checks open wants, never-checked first and then the longest since their
 * last check, until the time budget runs out. `unchecked` checks only wants that have never been checked (a new want);
 * `all` re-checks every open want, which is how new stock reaches old wants. `new_stock` lists wants that had been
 * checked before and got a match they did not have: the "one just came in" news. A want's first check is not news.
 */
export async function checkOpenWants(scope: "unchecked" | "all", limit = 200, budgetMs = 600_000): Promise<BatchCheck> {
  const due = await queryPg<{ id: string; ref: string | null; party: string | null; summary: string; checked: boolean }>(
    `select l.id, l.ref, l.party, l.summary, (r.demand_id is not null) as checked
     from crm_bulk_listings l left join crm_demand_match_runs r on r.demand_id = l.id
     where l.kind = 'demand' and l.status in ('open', 'qualifying') and ($1::text = 'all' or r.demand_id is null)
     order by r.checked_at nulls first, l.created_at desc
     limit $2`, [scope, limit]);
  const started = Date.now();
  const result: BatchCheck = { checked: 0, left: 0, new_stock: [], errors: [] };
  for (const [index, want] of due.entries()) {
    if (Date.now() - started > budgetMs) { result.left = due.length - index; break; }
    try {
      const check = await checkWant(want.id);
      result.checked += 1;
      const fresh = (check?.matches ?? []).filter((m) => m.is_new);
      if (want.checked && fresh.length) {
        result.new_stock.push({ ref: want.ref, buyer: want.party, wants: want.summary, items: fresh.map((m) => m.label) });
      }
    } catch (error) {
      result.errors.push(`${want.ref ?? want.id}: ${error instanceof Error ? error.message : String(error)}`.slice(0, 200));
    }
  }
  return result;
}

/** Closing reasons that are housekeeping, not a lost buyer. */
const NOT_LOST = ["duplicate", "not_demand", "moved_to_profile", "test"];

/** The Monday digest: one short message for Alex, Sean and Ari, from the same wants the Demand page shows. */
export async function demandDigest(today = new Date()): Promise<string> {
  const wants = await listWants("all");
  const day = (iso: string | null) => iso ? Math.round((Date.parse(`${today.toISOString().slice(0, 10)}T00:00:00Z`) - Date.parse(`${iso.slice(0, 10)}T00:00:00Z`)) / 864e5) : 0;
  const waiting = wants.filter((w) => w.waiting_on === "us" && day(w.waiting_since ?? w.asked_on) >= 1)
    .sort((a, b) => (a.waiting_since ?? "").localeCompare(b.waiting_since ?? ""));
  const weekAgo = new Date(today.getTime() - 7 * 864e5).toISOString().slice(0, 10);
  const fresh = wants.filter((w) => (w.asked_on ?? "") >= weekAgo).length;
  const quoted = wants.filter((w) => ["Quoted", "Offered", "Negotiating", "Agreed"].includes(w.stage)).length;
  const [closed] = await queryPg<{ won: number; lost: number; reasons: string | null }>(
    `select count(*) filter (where closed_reason = 'bought_from_us')::int as won,
       count(*) filter (where closed_reason <> 'bought_from_us')::int as lost,
       string_agg(distinct replace(closed_reason, '_', ' '), ', ') filter (where closed_reason <> 'bought_from_us') as reasons
     from crm_bulk_listings
     where kind = 'demand' and status = 'closed' and updated_at >= now() - interval '7 days'
       and not (coalesce(closed_reason, '') = any($1::text[]))`, [NOT_LOST]);
  const matched = await queryPg<{ ref: string | null }>(
    `select distinct l.ref from crm_demand_matches m join crm_bulk_listings l on l.id = m.demand_id
     where m.first_seen >= now() - interval '7 days' and m.status <> 'gone' and l.status in ('open', 'qualifying')
       -- New stock, not the want's first check: found more than an hour after the want's first match was saved.
       and m.first_seen > (select min(first_seen) from crm_demand_matches f where f.demand_id = m.demand_id) + interval '1 hour'
     order by l.ref`);
  const unmatched = wants.filter((w) => w.checked_at && w.matches.live === 0);
  // Closing needs an outcome: open requests 30 days old with nothing offered (no saved offer, no live deal) are put to
  // a person to close with a reason. Qualifying lines are left out: their question expires them by itself.
  const liveDeal = (line: string) => `exists (select 1 from crm_bulk_offers o where o.role = 'counterparty'
      and ${line}.id in (o.bulk_listing_id, o.counterpart_id) and o.stage in ('offered', 'negotiating', 'contract_out', 'signed', 'invoiced'))`;
  const stale = await queryPg<{ ref: string | null; buyer: string | null; total: number }>(
    `select v.ref, v.buyer, count(*) over ()::int as total from demand_v v
     where v.demand_status = 'open' and not v.standing and v.legacy_status = 'open'
       and v.asked_on <= current_date - 30 and v.last_offered_on is null and not ${liveDeal("v")}
     order by v.asked_on, v.ref limit 8`);
  // Standing lines (Repeat, or a standing ask not yet reviewed) are re-confirmed per buyer every 3 months (demand_v.reconfirm_due,
  // which owns the rule and the interval): one question per buyer, never one per line, and none while an offer to them is live (guardrail 5).
  const reconfirm = await queryPg<{ buyer: string | null; lines: number; total: number }>(
    `select min(v.buyer) as buyer, count(*)::int as lines, count(*) over ()::int as total from demand_v v
     where v.reconfirm_due
       and not exists (select 1 from demand_v w where w.company_id = v.company_id and w.demand_status = 'open' and ${liveDeal("w")})
     group by coalesce(v.company_id, v.person_id, v.id)
     order by min(v.last_confirmed_on) nulls first, min(v.buyer) limit 10`);
  const lines: string[] = [`Demand, week to ${today.toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short", timeZone: "Europe/London" })}`];
  if (waiting.length) {
    const oldest = waiting[0];
    lines.push(`${waiting.length} waiting on us. Oldest: ${oldest.ref ?? ""} ${oldest.buyer ?? "a buyer"}, ${oldest.wants.slice(0, 60)}, ${day(oldest.waiting_since ?? oldest.asked_on)} days.`);
  } else {
    lines.push("Nobody is waiting on us.");
  }
  const lost = closed?.lost ? `${closed.lost} lost${closed.reasons ? ` (${closed.reasons})` : ""}` : "0 lost";
  lines.push(`This week: ${fresh} new, ${closed?.won ?? 0} won, ${lost}. Open with an offer out: ${quoted}.`);
  if (matched.length) lines.push(`New stock matched ${matched.length} open want${matched.length === 1 ? "" : "s"}: ${matched.slice(0, 8).map((m) => m.ref).join(", ")}.`);
  if (unmatched.length) lines.push(`No match yet (${unmatched.length}): ${unmatched.slice(0, 5).map((w) => `${w.ref} ${w.wants.slice(0, 40)}`).join("; ")}.`);
  const more = (shown: number, total: number) => (total > shown ? `, and ${total - shown} more` : "");
  if (stale.length) {
    const total = stale[0].total;
    lines.push(`Open 30+ days, nothing offered (${total}): ${stale.map((w) => `${w.ref} ${(w.buyer ?? "").slice(0, 30)}`).join("; ")}${more(stale.length, total)}. Close any in Claude with a reason, like "W-xxxx not filled: no supply".`);
  }
  if (reconfirm.length) {
    const total = reconfirm[0].total;
    lines.push(`Ask to re-confirm (standing buyers, 3 months since): ${reconfirm.map((b) => `${b.buyer ?? "a buyer"} (${b.lines} line${b.lines === 1 ? "" : "s"})`).join("; ")}${more(reconfirm.length, total)}.`);
  }
  lines.push("Say a code in Claude to work on any of these.");
  return lines.join("\n");
}
