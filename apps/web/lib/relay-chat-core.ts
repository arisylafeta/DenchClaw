/**
 * Relay for Alex's chats, the pure part: whether a draft is still current, and the plain flags a card carries so the
 * morning list shows what needs his eye before he approves anything.
 */

export type DraftStatus = "ready" | "stale" | "no draft";
export type Newest = { at: string | null; inbound: boolean } | null;

/**
 * A draft is stale when the conversation moved on after it was written: they wrote again, or we wrote to them since.
 * Either way it answers a conversation that no longer exists (Fabio's 30 Nov draft still offered "Tue 1 Dec" on 5 Dec).
 */
export function draftStatus(draftAt: string | null | undefined, newest: Newest): DraftStatus {
  if (!draftAt) return "no draft";
  if (newest?.at && Date.parse(newest.at) > Date.parse(draftAt) + 60_000) return "stale";
  return "ready";
}

const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const DATE = /\b(?:(mon|tue|wed|thu|fri|sat|sun)[a-z]*,?\s+)?(\d{1,2})(?:st|nd|rd|th)?\s+(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\b/gi;

/** Dates the draft mentions that are already past (a call slot or a deadline that has gone). */
export function pastDates(body: string, now: Date): string[] {
  const out: string[] = [];
  const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  for (const m of body.matchAll(DATE)) {
    const day = Number(m[2]), month = MONTHS.indexOf(m[3].toLowerCase().slice(0, 3));
    if (month < 0 || day < 1 || day > 31) continue;
    // The year: this year, unless that lands more than ~10 months ahead (a December email naming January means next year).
    let year = now.getUTCFullYear();
    if (Date.UTC(year, month, day) - today > 300 * 86_400_000) year -= 1;
    else if (today - Date.UTC(year, month, day) > 300 * 86_400_000) year += 1;
    if (Date.UTC(year, month, day) < today) out.push(m[0].trim());
  }
  return [...new Set(out)];
}

/** "Tomorrow" or "today" in a draft written on an earlier day now points at the wrong day. */
export function relativeDay(body: string, draftAt: string | null | undefined, now: Date): boolean {
  if (!draftAt) return false;
  const written = new Date(draftAt);
  const sameDay = written.getUTCFullYear() === now.getUTCFullYear() && written.getUTCMonth() === now.getUTCMonth() && written.getUTCDate() === now.getUTCDate();
  return !sameDay && /\b(tomorrow|today|this (morning|afternoon|evening)|tonight)\b/i.test(body);
}

const PRICE_GAP = /^\s*price for .*\(ref [^)]*\)\s*$/i; // Relay fills these from the stock price itself
const CALL_GAP = /\b(calls?|meeting|slots?|zoom|teams|catch[- ]?up)\b|\b(alternative|another|meeting|call) time\b|\b\d{1,2}[:.]\d{2}\b/i;
export const CALL_GAP_FLAG = "a call time is left as a gap: it should come from Alex's calendar";

/**
 * The draft's gaps: what only Alex can fill (his WhatsApp number, an offer figure), and the call times, which the writer
 * should have taken from his calendar. Price gaps aren't listed: Relay fills them. relay_check_drafts.py reads gaps the same way.
 */
export function draftGaps(body: string): { needsYou: string[]; callTimes: string[] } {
  const texts = [...body.matchAll(/\[BLANK:([^\]]*)\]/g)].map((m) => m[1].trim()).filter((t) => !PRICE_GAP.test(t));
  return { needsYou: texts.filter((t) => !CALL_GAP.test(t)), callTimes: texts.filter((t) => CALL_GAP.test(t)) };
}

/** What a card says is wrong before Alex approves, found in code: a call time left as a gap, a stale "today", a file it claims to attach. */
export function draftFlags(body: string, draftAt: string | null | undefined, now: Date, files = 0): string[] {
  const flags: string[] = [];
  if (draftGaps(body).callTimes.length) flags.push(CALL_GAP_FLAG);
  if (relativeDay(body, draftAt, now)) flags.push("says today or tomorrow, but was written on an earlier day");
  if (!files && /\b(attached|attaching|enclosed|see attachment)\b/i.test(body)) flags.push("says something is attached, but nothing is");
  return flags;
}

/**
 * One line for a card: whether its drafts can go as they are. "stale" and "no draft" first; otherwise ready, with what is
 * wrong (the checker's notes and the flags in code) and what needs Alex (gaps), e.g. "ready · 1 needs you" or "2 wrong · 1 needs you".
 */
export function cardSummary(status: DraftStatus, wrong: number, needsYou: number): string {
  if (status !== "ready") return status;
  const parts = [wrong ? `${wrong} wrong` : "ready", ...(needsYou ? [`${needsYou} needs you`] : [])];
  return parts.join(" · ");
}

/**
 * What a card asks Alex to check, found in code: dates that have passed. Often right (a refund agreed on 10 Nov), but a
 * call slot or deadline that has gone is wrong; the checker, which reads the context, flags those.
 */
export function draftChecks(body: string, now: Date): string[] {
  const past = pastDates(body, now);
  return past.length ? [`mentions past ${past.length === 1 ? "date" : "dates"}: ${past.join(", ")}, fine if it's about what already happened`] : [];
}

/** The usual address forms of a full name: "Brian Dargan" as bdargan@, brian.dargan@, briandargan@, brian_dargan@, dargan.brian@. */
export function addressForms(words: string[]): string[] {
  if (words.length < 2) return [];
  const [first, last] = [words[0], words[words.length - 1]];
  return [`${first[0]}${last}`, `${first}.${last}`, `${first}${last}`, `${first}_${last}`, `${last}.${first}`, `${first}.${last[0]}`];
}

export function clip(text: string | null | undefined, max: number): string {
  const t = (text ?? "").replace(/\s+\n/g, "\n").trim();
  return t.length > max ? `${t.slice(0, max - 1).trimEnd()}…` : t;
}
