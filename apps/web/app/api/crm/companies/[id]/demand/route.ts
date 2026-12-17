import { currentUser } from "@/lib/auth";
import { companyDemandLines, companyStrip } from "@/lib/crm-postgres/demand-screen";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/** The company page's Demand panel and strip: the company's requests with their lines, and the computed strip. Read only. */
export async function GET(_req: Request, ctx: { params: Promise<{ id: string }> }) {
  const user = await currentUser();
  if (!user) return Response.json({ error: "Unauthorized" }, { status: 401 });
  const id = (await ctx.params).id?.trim();
  if (!id) return Response.json({ error: "Missing company id." }, { status: 400 });
  const strip = await companyStrip(id);
  if (!strip) return Response.json({ error: "Company not found." }, { status: 404 });
  return Response.json({ strip, lines: await companyDemandLines(id) });
}
