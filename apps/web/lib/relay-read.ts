import "server-only";
import { queryPg } from "./postgres";
import type { RelayItem } from "./relay";
import { readToken } from "./relay-chat-act-core";
import { internalSecret } from "./relay-learn";

/**
 * The chat's read token for an email as it is in the mailbox now: keyed on the thread's newest sent or received
 * message (the same states the scan counts), by id, so a new email changes it at once and nothing else does (not the
 * 12-minute scan, not Gmail rewriting a sent message's date). null when the internal secret can't be read.
 */
export async function readTokenFor(item: Pick<RelayItem, "id" | "mail_thread_id">): Promise<string | null> {
  const secret = internalSecret();
  if (!secret) { return null; }
  const [newest] = item.mail_thread_id
    ? await queryPg<{ id: string }>(
      `select m.id from mail_message m where m.thread_id = $1 and m.state in ('received', 'accepted')
       order by coalesce(m.sent_at, m.accepted_at, m.created_at) desc, m.id desc limit 1`, [item.mail_thread_id])
    : [];
  return readToken(secret, item.id, newest?.id ?? null);
}
