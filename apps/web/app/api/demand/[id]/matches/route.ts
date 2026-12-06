import { guardBulkTrades, notFound } from "@/lib/bulk-trades-route";
import { checkWant, findWant, savedMatches } from "@/lib/crm-postgres/demand-tracker";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const maxDuration = 120;
type Context = { params: Promise<{ id: string }> };

/** The matches saved for one want (its id or W- code), as they were at the last check. Shown at once when a row opens. */
export async function GET(_req: Request, { params }: Context) {
  const guard = await guardBulkTrades("Demand");
  if ("response" in guard) return guard.response;
  const want = await findWant(decodeURIComponent((await params).id));
  if (!want) return notFound("Want");
  return Response.json(await savedMatches(want.id));
}

/** A fresh check for one want: re-runs its Matches ranking and saves what is new and what has gone. No email, no model. */
export async function POST(_req: Request, { params }: Context) {
  const guard = await guardBulkTrades("Demand");
  if ("response" in guard) return guard.response;
  const want = await findWant(decodeURIComponent((await params).id));
  if (!want) return notFound("Want");
  const result = await checkWant(want.id);
  return result ? Response.json(result) : notFound("Want");
}
