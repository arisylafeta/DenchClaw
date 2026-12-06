import { demandDigest } from "@/lib/crm-postgres/demand-tracker";
import { internalAuthorised } from "@/lib/relay-learn";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/** The Monday demand digest as plain text (scheduled, internal secret only). Read only. */
export async function GET(req: Request) {
  if (!internalAuthorised(req)) return Response.json({ error: "Not found" }, { status: 404 });
  return Response.json({ text: await demandDigest() });
}
