// The Mail page's place, kept for this browser tab: opening a draft or another tab unmounts the page, and the
// workspace rewrites the URL without the page's own params, so coming back would otherwise start from scratch.
// Safe for client and server (every access is guarded).

/** The URL params the Mail page owns. */
export const INBOX_URL_KEYS = ["view", "q", "from", "to", "thread", "identity", "direction", "transport", "purpose", "state", "event",
  "campaign", "since", "until", "crmOnly", "showInternal", "campaignDetail"] as const;

const KEY = "inbox-session-v1";
type Saved = { query?: string; scroll?: Record<string, number>; conversation?: string | null };

function read(): Saved {
  try {
    const raw = typeof window === "undefined" ? null : window.sessionStorage.getItem(KEY);
    const value = raw ? JSON.parse(raw) : null;
    return value && typeof value === "object" ? value as Saved : {};
  } catch { return {}; }
}
function write(patch: Saved) {
  try { window.sessionStorage.setItem(KEY, JSON.stringify({ ...read(), ...patch })); } catch { /* storage unavailable */ }
}

/** True when the URL already says where the Mail page is (a deep link or a filter): it wins over the saved place. */
export function hasInboxParams(params: URLSearchParams): boolean {
  return INBOX_URL_KEYS.some((key) => params.has(key));
}

/** The params the Mail page starts from: the URL's when it has any of its own, else the ones saved last time. */
export function inboxStartParams(params: URLSearchParams): URLSearchParams {
  if (hasInboxParams(params)) {return params;}
  const saved = new URLSearchParams(read().query ?? "");
  const start = new URLSearchParams(params.toString());
  for (const key of INBOX_URL_KEYS) { const value = saved.get(key); if (value !== null) {start.set(key, value);} }
  return start;
}

/** Saves the page's own params (anything else in the URL belongs to the workspace). */
export function saveInboxParams(params: URLSearchParams) {
  const own = new URLSearchParams();
  for (const key of INBOX_URL_KEYS) { const value = params.get(key); if (value !== null) {own.set(key, value);} }
  write({ query: own.toString() });
}

export const savedInboxScroll = (view: string): number => read().scroll?.[view] ?? 0;
export function saveInboxScroll(view: string, top: number) { write({ scroll: { ...read().scroll, [view]: Math.max(0, Math.round(top)) } }); }

/** The conversation open in Conversations (kept out of the URL: there `thread` is a filter). */
export const savedConversation = (): string | null => read().conversation ?? null;
export function saveConversation(id: string | null) { write({ conversation: id }); }
