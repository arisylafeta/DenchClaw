import { guardBulkTrades } from "@/lib/bulk-trades-route";
import { listWants, type WantLane } from "@/lib/crm-postgres/demand-tracker";
import { listAllDemandLines, listDemandLines } from "@/lib/crm-postgres/demand-screen";
import { ownerFromEmail, type DemandView } from "@/lib/demand-screen";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const VIEWS: DemandView[] = ["open", "repeat", "history"];

/**
 * The Demand page. With ?view=all: the open, repeat and history lines in one call, and the signed-in owner. With
 * ?view=open|repeat|history: that view's product lines (Archived never) and the signed-in owner
 * (Alex, Ari or Sean, else null) for the owner filter's default. Without a view: every open want, as before
 * (?lane=one_off|bulk|all, default all). Read only.
 */
export async function GET(req: Request) {
  const guard = await guardBulkTrades("Demand");
  if ("response" in guard) return guard.response;
  const params = new URL(req.url).searchParams;
  const view = params.get("view");
  if (view === "all") return Response.json({ ...(await listAllDemandLines()), me: ownerFromEmail(guard.email) });
  if (view) {
    if (!VIEWS.includes(view as DemandView)) return Response.json({ error: "view must be all, open, repeat or history" }, { status: 400 });
    return Response.json({ lines: await listDemandLines(view as DemandView), me: ownerFromEmail(guard.email) });
  }
  const lane = params.get("lane");
  const chosen: WantLane | "all" = lane === "one_off" || lane === "bulk" ? lane : "all";
  return Response.json({ wants: await listWants(chosen) });
}
