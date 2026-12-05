import { internalAuthorised } from "@/lib/relay-learn";
import { chatTool, isChatTool } from "@/lib/relay-desk";
import { RelayError } from "@/lib/relay";
import { readBody } from "@/lib/relay-route";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const maxDuration = 120;
type Context = { params: Promise<{ tool: string }> };

/**
 * One Relay tool call from Alex's own Claude chats (relay_chat_mcp.py): { args }. Internal secret only. Read only: no desk
 * run and no open email. Answers { text }, or { error } with a reason the chat can act on.
 */
export async function POST(req: Request, { params }: Context) {
  if (!internalAuthorised(req)) return Response.json({ error: "Not found" }, { status: 404 });
  const { tool } = await params;
  if (!isChatTool(tool)) return Response.json({ error: "Unknown tool" }, { status: 404 });
  const body = await readBody(req);
  try {
    return Response.json({ text: await chatTool(tool, body?.args ?? {}) });
  } catch (error) {
    if (error instanceof RelayError) return Response.json({ error: error.message }, { status: error.status });
    console.error("relay chat tool", tool, error);
    return Response.json({ error: "That tool failed. Try again, or carry on without it." }, { status: 500 });
  }
}
