/**
 * Writing as Alex in his Claude chat, the pure part: the email rules (from his 102 drafts in "Emails - Drafting" and his
 * edits of them, 30 Oct to 4 Dec 2026) and picking the edit pairs and portfolio entries that fit one email.
 */

export const CHAT_EMAIL_RULES = [
  "Work like \"Emails - Drafting\": Alex gives a gist (often a few words, sometimes his exact sentences). Look up what you need first (the thread, his other threads with them, WhatsApp, the CRM and marketplace), then write the email in his voice. Keep every sentence he gave word for word; fix only typos and clarity.",
  "Write from his own emails first (his last emails to this person, then his replies to similar emails, then the voice guide). The portfolio is for moves, never wording or facts. Where they disagree, his own habits win.",
  "Plain text. No bold, headings or markdown in the email. Bullets only for a list of items (packs, documents, questions), as simple \"- \" lines; numbered questions are fine.",
  "Short: about 110 words, unless specs or prices need more. Two to four short paragraphs.",
  "Polite, warm asks: \"could you please…\", \"if possible\", \"when you get the chance\". Never clipped fragments like \"Test PDFs.\".",
  "Open with \"Hi {first name},\". After a weekend or a long gap, one warm line first (\"Hope you had a good weekend.\"), never more. Sorry for a slow reply only when it was slow.",
  "Sign off \"Thanks,\" when the email asks them for something, otherwise \"Best,\", or match how he signs off with this person. Then \"Alex\". Never write the signature block.",
  "Candid founder, plain, not effusive: no \"great news\", no pitch language, no jokes he didn't make. When asked for warmer, add one human line, not three.",
  "Answer in the chat with the email first (as a quote), then at most four short bullets: where it stands, and what to check before sending. No essays.",
  "Save it in Relay with relay_write (the reply) or relay_add_email (an email that goes with it), never as a Gmail draft. When the words are Alex's, pass alex_words: true.",
];

export type EditPair = { source: string; to: string | null; contact_type: string | null; draft: string; sent: string; sent_at: string };

/** How he edits Claude's drafts: pairs to this person first, then the same kind of contact, then the newest. */
export function pickEdits(pairs: EditPair[], email: string | null, contactType: string | null, k = 3): EditPair[] {
  const who = (email ?? "").toLowerCase();
  const score = (p: EditPair) => [who && (p.to ?? "").toLowerCase() === who ? 1 : 0, contactType && p.contact_type === contactType ? 1 : 0, Date.parse(p.sent_at) || 0];
  return [...pairs].sort((a, b) => {
    const [x, y] = [score(a), score(b)];
    return y[0] - x[0] || y[1] - x[1] || y[2] - x[2];
  }).slice(0, k).map((p) => ({ ...p, draft: p.draft.slice(0, 1200), sent: p.sent.slice(0, 1200) }));
}

export type PortfolioEntry = { name: string; kind: string; text: string };

/** A first email to someone gets the cold and intro examples; an ongoing relationship the follow-up and intro ones. */
export function pickPortfolio(entries: PortfolioEntry[], firstTouch: boolean, k = 2): PortfolioEntry[] {
  const want = firstTouch ? /cold|first touch|intro/i : /follow|intro|relationship|after a call|thanks/i;
  return entries.filter((e) => want.test(e.kind)).slice(0, k);
}

/** Email text from a chat: plain text, as Alex writes (no markdown bold, headings or code marks slip into an email). */
export function plainEmail(body: string): string {
  return body.replace(/\*\*(.+?)\*\*/g, "$1").replace(/__(.+?)__/g, "$1").replace(/^#{1,6}\s+/gm, "").replace(/`([^`]+)`/g, "$1")
    .replace(/^\s*[•·]\s+/gm, "- ").replace(/\n{3,}/g, "\n\n").trim();
}
