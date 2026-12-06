import "server-only";
import { AUTO_NOTE } from "./relay-auto-note";
import { listWaiting } from "./relay-rank";
import { draftFromNote, RelayError } from "./relay";
import { startDesk, waitForDesk } from "./relay-desk";
import { queryPg } from "./postgres";
import { staleReply } from "./relay-chat";
import { fixNote } from "./relay-desk-core";

/** How many replies one run writes, how many desk turns run at once, and when it stops starting new ones, so a run ends
 * well before the next. */
const PER_RUN = 6;
const AT_ONCE = 4;
const RUN_BUDGET_MS = 12 * 60_000;

export type PrepareResult = { drafted: { itemId: string; name: string }[]; failed: { itemId: string; name: string; why: string }[]; skipped: number };

type Row = { openId: string; name: string; redraft?: boolean };

/**
 * Writes Relay's reply, ahead of time, for the people waiting on Alex (best first, every band) who have none, or
 * whose draft is stale (they or we wrote since it was made), so the morning list opens with current drafts and Relay's
 * prices in. A stale draft is rewritten in place. Never sends. Each reply is a desk turn in mode "ahead" (the
 * email's own Claude Code session, which looks up what a good reply needs), best first, at most AT_ONCE at a time. When the
 * desk can't start, the one-shot draft is the fallback. An email with a current unsent draft, a running job or a desk turn
 * is left alone. perRun: how many to write (more on the overnight run).
 */
export async function prepareDrafts(ownerId: string, perRun = PER_RUN): Promise<PrepareResult> {
  const started = Date.now();
  const view = await listWaiting(ownerId);
  // Everyone waiting, best first: a draft is written once and redone only when the conversation moves on, so after the
  // first night this is just the new emails. Lime's NDA chase sat 60th, in "later", with no draft (6 Dec 2026). Noise
  // (automated, admin, the other tab: a score below zero) is left out.
  const top = [...view.bands.now, ...view.bands.today, ...view.bands.week, ...view.bands.later].filter((r) => r.score >= 0);
  const rows: Row[] = [];
  for (const r of top) {
    if (!r.hasDraft) { rows.push({ openId: r.openId, name: r.name }); continue; }
    const stale = await staleReply(ownerId, [...new Set([...r.itemIds, ...r.reviewIds])]);
    if (stale) rows.push({ openId: stale, name: r.name, redraft: true });
  }
  const ids = rows.map((r) => r.openId);
  const busy = new Set((await queryPg<{ id: string }>(
    `select i.id from relay_item i where i.id = any($1) and (
       exists (select 1 from relay_draft d where d.item_id = i.id and d.state in ('draft', 'gmail') and not (i.id = any($2)))
       or exists (select 1 from relay_job j where j.item_id = i.id and j.status in ('queued', 'running', 'ready', 'finalising'))
       or exists (select 1 from relay_desk_run r where r.item_id = i.id and r.status in ('queued', 'running', 'stopping')))`,
    [ids, rows.filter((r) => r.redraft).map((r) => r.openId)])).map((r) => r.id));
  const result: PrepareResult = { drafted: [], failed: [], skipped: 0 };
  const queue = rows.filter((r) => {
    if (busy.has(r.openId)) { result.skipped++; return false; }
    return true;
  }).slice(0, perRun);

  const draftOne = async (row: Row) => {
    try {
      let run;
      try {
        run = await startDesk(row.openId, ownerId, "ahead", "");
      } catch (error) {
        // Only "the desk can't start" falls back; a turn already running (409) means the email is being worked on.
        if (!(error instanceof RelayError && error.status === 503)) throw error;
        await draftFromNote(row.openId, ownerId, AUTO_NOTE, "quick");
        result.drafted.push({ itemId: row.openId, name: row.name });
        return;
      }
      const status = await waitForDesk(run.id, "ahead");
      const [made] = await queryPg<{ id: string }>("select id from relay_draft where item_id = $1 and role = 'primary' and state in ('draft', 'gmail') limit 1", [row.openId]);
      if (status === "done" && made) result.drafted.push({ itemId: row.openId, name: row.name });
      else result.failed.push({ itemId: row.openId, name: row.name, why: status === "done" ? "The desk finished without a reply." : `The desk turn ${status}.` });
    } catch (error) {
      if (!(error instanceof RelayError)) console.error("relay prepare", row.openId, error);
      result.failed.push({ itemId: row.openId, name: row.name, why: error instanceof Error ? error.message : "failed" });
    }
  };

  // AT_ONCE workers each take the best email left; none starts a new one once the budget is spent.
  await Promise.all(Array.from({ length: Math.min(AT_ONCE, queue.length) }, async () => {
    for (let row = queue.shift(); row; row = queue.shift()) {
      if (Date.now() - started > RUN_BUDGET_MS) return;
      await draftOne(row);
    }
  }));
  return result;
}

export type FixResult = { outcome: "fixed" | "unchanged" | "skipped" | "failed"; why?: string; version?: string; said?: string };

/**
 * The fix-up pass: one desk turn that corrects what the checker (relay_check_drafts.py) found in a reply Relay wrote, in
 * place. Only for the version the checker read, and never for a draft Alex has edited himself (his edit stands). The
 * checker calls this once per email per run (the reply's problems and those of the emails that go with it, labelled), then
 * reads the changed versions again. Never sends.
 */
export async function fixDraft(ownerId: string, draftId: string, version: string, mustFix: string[]): Promise<FixResult> {
  const problems = mustFix.map((m) => m.trim()).filter(Boolean).slice(0, 8); // the reply's and the emails' that go with it
  if (!problems.length) return { outcome: "skipped", why: "Nothing to fix." };
  const [row] = await queryPg<{ item_id: string; version: string; alex_edited: boolean }>(
    `select d.item_id, m.updated_at::text as version,
            exists (select 1 from jsonb_array_elements(d.history) h where h->>'by' = 'alex') as alex_edited
       from relay_draft d join mail_message m on m.id = d.mail_message_id join relay_item i on i.id = d.item_id
      where d.id = $1 and i.owner_id = $2::uuid and i.status in ('open', 'review') and d.state = 'draft' and m.state = 'draft'`,
    [draftId, ownerId]);
  if (!row) return { outcome: "skipped", why: "The draft isn't open any more." };
  if (row.version !== version) return { outcome: "skipped", why: "The draft changed since it was checked." };
  if (row.alex_edited) return { outcome: "skipped", why: "Alex edited this draft himself." };
  let startedAt: string;
  try {
    const run = await startDesk(row.item_id, ownerId, "ahead", fixNote(problems));
    startedAt = run.created_at;
    const status = await waitForDesk(run.id, "ahead");
    if (status !== "done") return { outcome: "failed", why: `The desk turn ${status}.` };
  } catch (error) {
    return { outcome: "failed", why: error instanceof Error ? error.message : "failed" };
  }
  // The writer's own account of the turn: what it changed, or why it left a point (it can see Alex's calendar, the checker can't).
  const [said] = await queryPg<{ text: string }>(
    "select text from relay_talk where item_id = $1 and role = 'relay' and created_at >= $2::timestamptz order by created_at desc limit 1", [row.item_id, startedAt]);
  const [after] = await queryPg<{ version: string }>(
    "select m.updated_at::text as version from relay_draft d join mail_message m on m.id = d.mail_message_id where d.id = $1", [draftId]);
  const words = said?.text ? said.text.slice(0, 1500) : undefined;
  return after && after.version !== version ? { outcome: "fixed", version: after.version, said: words } : { outcome: "unchanged", said: words };
}
