import { checkOpenWants } from "@/lib/crm-postgres/demand-tracker";
import { internalAuthorised } from "@/lib/relay-learn";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const maxDuration = 900;

/**
 * The background matcher (scheduled, internal secret only): ?scope=unchecked checks wants never checked (every 30
 * minutes), ?scope=all re-checks every open want (daily, so new stock reaches old wants). Rules only, no model, no email.
 */
export async function POST(req: Request) {
  if (!internalAuthorised(req)) return Response.json({ error: "Not found" }, { status: 404 });
  const params = new URL(req.url).searchParams;
  const scope = params.get("scope") === "all" ? "all" : "unchecked";
  const limit = Math.min(Math.max(Number(params.get("limit")) || 200, 1), 500);
  return Response.json(await checkOpenWants(scope, limit, 780_000));
}
