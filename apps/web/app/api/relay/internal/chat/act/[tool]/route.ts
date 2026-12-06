import { internalAuthorised } from "@/lib/relay-learn";
import { chatAct } from "@/lib/relay-chat-act";
import { RelayError } from "@/lib/relay";
import { DraftActionError } from "@/lib/mail-draft-actions";
import { readBody } from "@/lib/relay-route";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const maxDuration = 720; // an edit by Relay's writer can take minutes
type Context = { params: Promise<{ tool: string }> };

/**
 * One action from Alex's Claude chat (relay_chat_mcp.py): approve, edit, skip, done, snooze, send, send later, stop.
 * { args } with args.dry_run for a trial that changes nothing. Internal secret only. Answers { text } (JSON), or { error }
 * with the reason the chat should tell him.
 */
export async function POST(req: Request, { params }: Context) {
  if (!internalAuthorised(req)) return Response.json({ error: "Not found" }, { status: 404 });
  const { tool } = await params;
  const body = await readBody(req);
  try {
    return Response.json({ text: JSON.stringify(await chatAct(tool, body?.args ?? {})) });
  } catch (error) {
    if (error instanceof RelayError) return Response.json({ error: error.message }, { status: error.status });
    if (error instanceof DraftActionError) return Response.json({ error: error.message }, { status: 409 });
    console.error("relay chat act", tool, error);
    return Response.json({ error: "That didn't work. Nothing was sent." }, { status: 500 });
  }
}
