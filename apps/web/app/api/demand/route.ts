import { guardBulkTrades } from "@/lib/bulk-trades-route";
import { listWants, type WantLane } from "@/lib/crm-postgres/demand-tracker";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/** The Demand page: every open buyer want, one-off and bulk (?lane=one_off|bulk|all, default all). Read only. */
export async function GET(req: Request) {
  const guard = await guardBulkTrades("Demand");
  if ("response" in guard) return guard.response;
  const lane = new URL(req.url).searchParams.get("lane");
  const chosen: WantLane | "all" = lane === "one_off" || lane === "bulk" ? lane : "all";
  return Response.json({ wants: await listWants(chosen) });
}
