import "server-only";

// Buyer wants for Alex's Claude chats (relay_wants, relay_want): the Demand page's rows and saved matches, read only.
// A want is named by its W- code, so "W-7f3a: offer the 62 kWh instead" finds it in one call.
import { findWant, listWants, savedMatches, type Want, type WantLane } from "./crm-postgres/demand-tracker";
import { queryPg } from "./postgres";
import { RelayError } from "./relay";
import { closePlan, outcomeWords, wantRef, type WantSize } from "./relay-wants-core";

function daysSince(iso: string | null): number | null {
  if (!iso) return null;
  const then = Date.parse(`${iso.slice(0, 10)}T00:00:00Z`);
  return Number.isFinite(then) ? Math.max(0, Math.round((Date.now() - then) / 864e5)) : null;
}

type LineFacts = { size: WantSize; repeat: boolean; standing: boolean };

/** Size (Bulk at 400 kWh or EUR 20k, Small, Unknown), Repeat and standing for each want, from demand_v. Standing is
 * Repeat, or a standing ask not yet reviewed for Repeat: either way it is never closed as filled. */
async function lineFacts(ids: string[]): Promise<Map<string, LineFacts>> {
  if (!ids.length) return new Map();
  const rows = await queryPg<{ id: string } & LineFacts>(
    "select id, size, repeat, standing from demand_v where id = any($1::text[])", [ids]);
  return new Map(rows.map((r) => [r.id, { size: r.size, repeat: r.repeat, standing: r.standing }]));
}

/** One line per want, the shape the morning list shows. */
export function wantLine(want: Want, facts?: LineFacts) {
  const days = daysSince(want.waiting_since ?? want.asked_on);
  return {
    ref: want.ref, size: facts?.size ?? "unknown",
    standing: facts?.repeat ? "repeat" : facts?.standing ? "standing, Repeat not yet confirmed" : "no",
    lane: want.lane === "one_off" ? "one-off" : "bulk", buyer: want.buyer, email: want.email,
    wants: want.wants, quantity: want.quantity ?? "not stated", budget: want.budget, location: want.location,
    source: want.source, asked_on: want.asked_on, stage: want.stage,
    waiting: want.waiting_on === "them" ? "on them" : days == null ? null : `on us, ${days} day${days === 1 ? "" : "s"}`,
    matches: want.matches.live ? `${want.matches.live} saved, best: ${want.matches.best}` : want.checked_at ? "none found" : "not checked yet",
  };
}

/** Open wants, longest waiting on us first; with a size, only wants of that size. */
export async function chatWants(lane: WantLane | "all", limit: number, size: WantSize | "all" = "all") {
  const all = await listWants(lane);
  const facts = await lineFacts(all.map((w) => w.id));
  const wants = size === "all" ? all : all.filter((w) => (facts.get(w.id)?.size ?? "unknown") === size);
  const shown = wants.slice(0, limit).map((w) => wantLine(w, facts.get(w.id)));
  return { total: wants.length, waiting_on_us: wants.filter((w) => w.waiting_on === "us").length, wants: shown,
    more: wants.length > shown.length ? `${wants.length - shown.length} more: ask with a higher limit` : null };
}

/** One want by its W- code (or id): the want and its saved matches. */
export async function chatWant(ref: string) {
  const want = await findWant(wantRef(ref));
  if (!want) throw new RelayError(404, `No want ${ref}. Codes look like W-7f3a; relay_wants lists them.`);
  const saved = await savedMatches(want.id);
  const facts = await lineFacts([want.id]);
  return {
    want: wantLine(want, facts.get(want.id)), owner: want.owner, next_action: want.next_action, last_checked: saved.checked_at,
    matches: saved.matches.map((m) => ({
      item: m.label, where: m.detail, why: m.fit, covers: m.covers != null && m.needed ? `${Math.min(m.covers, m.needed)} of ${m.needed}` : m.covers,
      price: m.price ?? "not priced", status: m.status === "gone" ? "no longer found" : m.status,
    })),
    note: "Read only. A fresh check runs when the want is opened on the CRM's Demand page. Never name the seller or its town to the buyer.",
  };
}

/** Closes a want with its outcome (relay_want_close): filled, or not filled with a reason. dry_run shows the change. */
export async function closeWant(ref: string, outcome: string, reason: string, short: boolean, dryRun: boolean) {
  const code = wantRef(ref);
  const [line] = await queryPg<{ id: string; ref: string | null; buyer: string | null; summary: string; standing: boolean;
    demand_status: string | null; demand_status_reason: string | null; filled_short: boolean }>(
    `select id, ref, buyer, summary, standing, demand_status, demand_status_reason, filled_short
     from demand_v where id = $1 or upper(ref) = upper($1)`, [code]);
  if (!line) throw new RelayError(404, `No want ${code}. Codes look like W-7f3a; relay_wants lists them.`);
  const name = line.ref ?? line.id;
  if (line.demand_status !== "open") {
    throw new RelayError(409, `${name} is already closed: ${outcomeWords(line.demand_status, line.demand_status_reason, line.filled_short)}.`);
  }
  const plan = closePlan(outcome, reason, line.standing, short);
  if ("error" in plan) throw new RelayError(400, plan.error);
  const said = outcomeWords(plan.demand_status, plan.demand_status_reason, plan.filled_short);
  const want = { ref: line.ref, buyer: line.buyer, wants: line.summary };
  if (dryRun) return { dry_run: true, ...want, would_close_as: said, note: "Nothing changed. Show Alex, then run it without dry_run." };
  // The status change lands in the line's Activity through the listing's status trigger.
  const done = await queryPg<{ id: string }>(
    `update crm_bulk_listings set status = 'closed', closed_reason = $2, demand_status = $3, demand_status_reason = $4,
       filled_short = $5, updated_at = now()
     where id = $1 and kind = 'demand' and demand_status = 'open' returning id`,
    [line.id, plan.closed_reason, plan.demand_status, plan.demand_status_reason, plan.filled_short]);
  if (!done.length) throw new RelayError(409, `${name} was closed by someone else just now; nothing changed.`);
  return { ...want, closed_as: said };
}
