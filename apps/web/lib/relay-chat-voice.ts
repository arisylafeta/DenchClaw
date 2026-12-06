import "server-only";
import { readdir, readFile } from "node:fs/promises";
import { queryPg } from "./postgres";
import { voiceFor } from "./relay";
import { stripQuoted } from "./relay-context-core";
import { readLessons } from "./relay-lessons";
import { addressesOf } from "./relay-people";
import { CHAT_EMAIL_RULES, pickEdits, pickPortfolio, type EditPair, type PortfolioEntry } from "./relay-chat-voice-core";

/**
 * Everything Alex's Claude chat needs to write an email the way "Emails - Drafting" did, for one email: his voice guide,
 * the card for this kind of email and his closest real replies (relay_voice, from his sent mail), his last emails to this
 * person, pairs of a Claude/Relay draft and what he actually sent (how he edits), his great-emails portfolio, his lessons,
 * and the email rules. Read only.
 */
const PACK = process.env.RELAY_VOICE_PACK || "/root/.hermes/workspace/relay/voice-pack";

async function edits(): Promise<EditPair[]> {
  try {
    return (await readFile(`${PACK}/edits.jsonl`, "utf8")).split("\n").filter(Boolean).map((l) => JSON.parse(l) as EditPair);
  } catch { return []; }
}

async function portfolio(): Promise<PortfolioEntry[]> {
  try {
    const dir = `${PACK}/portfolio`;
    const names = (await readdir(dir)).filter((n) => n.endsWith(".md") && n !== "README.md").sort().reverse();
    return Promise.all(names.map(async (name) => {
      const text = await readFile(`${dir}/${name}`, "utf8");
      return { name, kind: (text.match(/^kind:\s*(.+)$/m)?.[1] ?? "").trim(), text };
    }));
  } catch { return []; }
}

/** His last emails to this person (any of their addresses), newest first, without the quoted thread or signature. */
async function toPerson(ownerId: string, email: string | null) {
  if (!email) return [];
  const list = (await addressesOf(ownerId, email)).map((a) => a.toLowerCase());
  const rows = await queryPg<{ at: string; subject: string | null; body: string | null }>(
    `select coalesce(sent_at, accepted_at, created_at)::text as at, subject, body_text as body from mail_message
      where direction = 'outbound' and state in ('accepted', 'frozen') and campaign_id is null
        and exists (select 1 from unnest(coalesce(to_emails, '{}')) a where lower(a) = any($1))
      order by coalesce(sent_at, accepted_at, created_at) desc limit 4`, [list]);
  return rows.map((r) => ({ at: r.at, subject: r.subject, text: stripQuoted(r.body ?? "").split(/\n(?:Alex Polglase|FOUNDER)/)[0].trim().slice(0, 1500) }));
}

export async function chatVoice(ownerId: string, itemId: string) {
  const [item] = await queryPg<{ counterpart_email: string | null; situation: string | null; contact_type: string | null; last_message: { text?: string } | null }>(
    "select counterpart_email, situation, contact_type, last_message from relay_item where id = $1 and owner_id = $2::uuid", [itemId, ownerId]);
  if (!item) return { error: "That email isn't in Relay." };
  const [voice, lessons, past, pairs, entries] = await Promise.all([
    voiceFor(ownerId, item, item.last_message?.text ?? ""), readLessons(), toPerson(ownerId, item.counterpart_email), edits(), portfolio(),
  ]);
  return {
    rules: CHAT_EMAIL_RULES,
    voice_guide: voice?.guide ?? null,
    this_kind_of_email: voice?.card ?? null,
    his_replies_to_similar_emails: voice?.examples ?? [],
    his_last_emails_to_them: past,
    how_he_edits_drafts: pickEdits(pairs, item.counterpart_email, item.contact_type, 3),
    portfolio: pickPortfolio(entries, past.length === 0, 2),
    lessons,
  };
}
