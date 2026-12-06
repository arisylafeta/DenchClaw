import "server-only";

// Buyer wants for Alex's Claude chats (relay_wants, relay_want): the Demand page's rows and saved matches, read only.
// A want is named by its W- code, so "W-7f3a: offer the 62 kWh instead" finds it in one call.
import { findWant, listWants, savedMatches, type Want, type WantLane } from "./crm-postgres/demand-tracker";
import { RelayError } from "./relay";

function daysSince(iso: string | null): number | null {
  if (!iso) return null;
  const then = Date.parse(`${iso.slice(0, 10)}T00:00:00Z`);
  return Number.isFinite(then) ? Math.max(0, Math.round((Date.now() - then) / 864e5)) : null;
}

/** One line per want, the shape the morning list shows. */
export function wantLine(want: Want) {
  const days = daysSince(want.waiting_since ?? want.asked_on);
  return {
    ref: want.ref, lane: want.lane === "one_off" ? "one-off" : "bulk", buyer: want.buyer, email: want.email,
    wants: want.wants, quantity: want.quantity ?? "not stated", budget: want.budget, location: want.location,
    source: want.source, asked_on: want.asked_on, stage: want.stage,
    waiting: want.waiting_on === "them" ? "on them" : days == null ? null : `on us, ${days} day${days === 1 ? "" : "s"}`,
    matches: want.matches.live ? `${want.matches.live} saved, best: ${want.matches.best}` : want.checked_at ? "none found" : "not checked yet",
  };
}

/** Open wants, longest waiting on us first. */
export async function chatWants(lane: WantLane | "all", limit: number) {
  const wants = await listWants(lane);
  const shown = wants.slice(0, limit).map(wantLine);
  return { total: wants.length, waiting_on_us: wants.filter((w) => w.waiting_on === "us").length, wants: shown,
    more: wants.length > shown.length ? `${wants.length - shown.length} more: ask with a higher limit` : null };
}

/** One want by its W- code (or id): the want and its saved matches. */
export async function chatWant(ref: string) {
  const want = await findWant(ref);
  if (!want) throw new RelayError(404, `No want ${ref}. Codes look like W-7f3a; relay_wants lists them.`);
  const saved = await savedMatches(want.id);
  return {
    want: wantLine(want), owner: want.owner, next_action: want.next_action, last_checked: saved.checked_at,
    matches: saved.matches.map((m) => ({
      item: m.label, where: m.detail, why: m.fit, covers: m.covers != null && m.needed ? `${Math.min(m.covers, m.needed)} of ${m.needed}` : m.covers,
      price: m.price ?? "not priced", status: m.status === "gone" ? "no longer found" : m.status,
    })),
    note: "Read only. A fresh check runs when the want is opened on the CRM's Demand page. Never name the seller or its town to the buyer.",
  };
}
