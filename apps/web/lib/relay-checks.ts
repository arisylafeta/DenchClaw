
/** "Before you send": plain checks on a Relay draft, shared by the page and its tests. No AI, no network. */

const MONEY = /[£€$]\s?\d[\d,]*(?:\.\d+)?\s?k?\b/gi;

/** "£1,500.00" and "£1500" compare equal; "€30k" is €30000. A trailing comma or full stop is not part of the number. */
export function normaliseAmount(raw: string): string {
  const text = raw.trim().replace(/[,.]+$/, "");
  const thousands = /k$/i.test(text);
  const value = Number(text.replace(/[^\d.]/g, "")) * (thousands ? 1000 : 1);
  return `${text[0]}${Number.isFinite(value) ? Math.round(value * 100) / 100 : text}`;
}

/** Money figures as written: "£1,500", "€30k". */
export const moneyIn = (text: string) => [...new Set((text.match(MONEY) ?? []).map((raw) => raw.trim().replace(/[,.]+$/, "")))];
