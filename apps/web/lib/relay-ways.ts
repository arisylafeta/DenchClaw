import "server-only";
import { queryPg } from "./postgres";
import type { MailDraft } from "./mail-types";
import { editableCopy } from "./mail-draft-actions";
import { hasGap } from "./relay-ways-core";

/** True when this mail is a Relay draft with a gap still in it. For the send routes outside Relay, so none of them sends one. */
export async function relayGapIn(mail: Pick<MailDraft, "id" | "identity_key" | "body_text">): Promise<boolean> {
  const [row] = await queryPg<{ id: string }>("select id from relay_draft where mail_message_id = $1 limit 1", [mail.id]);
  return !!row && hasGap((await editableCopy(mail)).main);
}
