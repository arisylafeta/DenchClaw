import { internalAuthorised } from "@/lib/relay-learn";
import { fixDraft } from "@/lib/relay-prepare";
import { RELAY_OWNER_EMAIL, RelayError } from "@/lib/relay";
import { queryPg } from "@/lib/postgres";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const maxDuration = 600;

/** The checker's fix-up pass (scripts/rebattery/relay_check_drafts.py --fix): one desk turn on one flagged draft. */
export async function POST(req: Request) {
  if (!internalAuthorised(req)) return Response.json({ error: "Not found" }, { status: 404 });
  try {
    const body = await req.json().catch(() => ({})) as { draft_id?: unknown; version?: unknown; must_fix?: unknown };
    if (typeof body.draft_id !== "string" || typeof body.version !== "string" || !Array.isArray(body.must_fix)) {
      return Response.json({ error: "draft_id, version and must_fix are required" }, { status: 400 });
    }
    const [owner] = await queryPg<{ id: string }>("select id from crm_users where lower(email) = lower($1)", [RELAY_OWNER_EMAIL]);
    if (!owner) return Response.json({ error: "No Relay owner" }, { status: 404 });
    return Response.json(await fixDraft(owner.id, body.draft_id, body.version, body.must_fix.filter((m): m is string => typeof m === "string")));
  } catch (error) {
    console.error("relay fixup", error);
    return Response.json({ error: error instanceof RelayError ? error.message : "The fix-up failed" }, { status: 500 });
  }
}
