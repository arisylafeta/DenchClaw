import { currentUser, sessionRevalidator } from "@/lib/auth";
import { resolveAgentBackend } from "@/lib/agent-backend";
import { queryPg } from "@/lib/postgres";
import { statusHub, type StatusDelta } from "@/lib/hermes-status-feed";
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Chats this user may see: their own and team-shared. Status of any other chat is never sent. */
async function visibleIds(userId: string): Promise<Set<string>> {
  const rows = await queryPg<{ stored_id: string }>("select stored_id from hermes_security.conversation_access where kind='solo' and deleted_at is null and (owner_id=$1 or visibility='team')", [userId]);
  return new Set(rows.map(row => row.stored_id));
}
/** Realtime working/blocked/background flags for the sidebar: one shared server tick, per-client deltas, no chat content. */
export async function GET(req: Request) {
  const user = await currentUser();
  if (!user) { return Response.json({ error: "Unauthorized" }, { status: 401 }); }
  if (resolveAgentBackend() !== "hermes") { return Response.json({ error: "Hermes is not enabled" }, { status: 404 }); }
  const revalidate = await sessionRevalidator();
  const encoder = new TextEncoder();
  let stop = () => {};
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      let closed = false; let visible = await visibleIds(user.id).catch(() => new Set<string>()); let refreshed = Date.now();
      const write = (text: string) => { if (!closed) { try { controller.enqueue(encoder.encode(text)); } catch { stop(); } } };
      const close = () => { if (closed) { return; } closed = true; clearInterval(heartbeat); unsubscribe(); try { controller.close(); } catch { /* Already closed. */ } };
      stop = close;
      const refresh = async () => {
        // Revocation and sharing changes reach the stream within 10 s; a logged-out session ends it.
        if (Date.now() - refreshed < 10_000) { return; }
        refreshed = Date.now();
        const actor = await revalidate().catch(() => null);
        if (!actor || actor.id !== user.id) { close(); return; }
        visible = await visibleIds(user.id).catch(() => visible);
      };
      let last: StatusDelta | null = null;
      const unsubscribe = statusHub().subscribe(delta => {
        void refresh().then(() => {
          if (closed) { return; }
          const set = Object.fromEntries(Object.entries(delta.set).filter(([id]) => visible.has(id)));
          const clear = delta.clear.filter(id => visible.has(id));
          last = { full: delta.full, set, clear };
          write(`event: status\ndata: ${JSON.stringify(last)}\n\n`);
        });
      });
      const heartbeat = setInterval(() => write(": heartbeat\n\n"), 15_000);
      req.signal.addEventListener("abort", close, { once: true });
      write(": open\n\n");
    },
    cancel() { stop(); },
  });
  return new Response(stream, { headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache, no-transform", "X-Accel-Buffering": "no", Connection: "keep-alive" } });
}
