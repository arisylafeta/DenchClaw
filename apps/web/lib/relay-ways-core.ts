
/**
 * Review, the pure part: the gaps in a draft and the other ways to answer an email.
 *
 * A gap is a place where the reply needs something only Alex knows (a price, a quantity, a day). Relay never writes
 * that for him: the draft carries a marker, the page shows it as a field to fill, and nothing with a gap can be sent.
 * A way is a whole reply that handles the email differently. One with a number the emails do not back is dropped.
 */

export type Way = { title: string; body: string };
export type WaysState<W extends Way = Way> = { status: "preparing" | "ready" | "failed"; picked: number; ways: W[]; at?: string };

/**
 * [BLANK: what is needed], a bare [BLANK], and the older all-capitals kind such as [PRICE]. Read loosely on purpose
 * ([BLANK - price], [BLANK price], [ PRICE ], a label with brackets of its own): a marker the page misses would show
 * as plain text and could be sent.
 */
const GAP = /\[\s*(?:(?:BLANK|Blank|blank)\b[ \t]*[:\-\u2013\u2014]?[ \t]*((?:[^\[\]]|\[[^\[\]]{0,40}\]){0,300})|([A-Z][A-Z ]{2,}))\s*\]/g;

export type Segment = { text: string } | { gap: string; index: number };

/** The draft as text and gaps, in order. A gap's label names what is missing; a bare marker has none. */
export function segments(body: string): Segment[] {
  const out: Segment[] = [];
  let at = 0;
  let index = 0;
  for (const m of body.matchAll(GAP)) {
    if (m.index > at) out.push({ text: body.slice(at, m.index) });
    out.push({ gap: (m[1] ?? m[2]?.toLowerCase() ?? "").replace(/\s+/g, " ").trim(), index: index++ });
    at = m.index + m[0].length;
  }
  if (at < body.length) out.push({ text: body.slice(at) });
  return out;
}

export const gapCount = (body: string) => [...body.matchAll(GAP)].length;
export const hasGap = (body: string) => gapCount(body) > 0;

/** The draft with each gap that has a value filled in. A gap with no value keeps its marker. */
export function fillGaps(body: string, values: readonly (string | undefined)[]): string {
  let index = 0;
  return body.replace(GAP, (marker) => values[index++]?.trim() || marker);
}
