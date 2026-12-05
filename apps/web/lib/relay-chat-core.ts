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

/** What a card warns about before Alex approves: gaps to fill, dates gone by, a file it claims to attach. */
export function draftFlags(body: string, draftAt: string | null | undefined, now: Date): string[] {
  const flags: string[] = [];
  const gaps = (body.match(/\[BLANK:[^\]]*\]/g) ?? []).length;
  if (gaps) flags.push(`${gaps} ${gaps === 1 ? "gap" : "gaps"} to fill`);
  const past = pastDates(body, now);
  if (past.length) flags.push(`mentions past ${past.length === 1 ? "date" : "dates"}: ${past.join(", ")}`);
  if (relativeDay(body, draftAt, now)) flags.push("says today or tomorrow, but was written on an earlier day");
  if (/\b(attached|attaching|enclosed|see attachment)\b/i.test(body)) flags.push("mentions an attachment: Relay can't attach files yet");
  return flags;
}

export function clip(text: string | null | undefined, max: number): string {
  const t = (text ?? "").replace(/\s+\n/g, "\n").trim();
  return t.length > max ? `${t.slice(0, max - 1).trimEnd()}…` : t;
}
