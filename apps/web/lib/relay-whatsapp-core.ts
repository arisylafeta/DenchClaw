/**
 * WhatsApp on Alex's morning list, the pure part: which chats wait on him, and which last messages need nothing back.
 * The server part is relay-whatsapp.ts.
 */

export type WaMessage = { at: string; text: string; file: boolean };
export type WaChat = {
  thread_id: string; phone: string | null; name: string | null; email: string | null; company: string | null;
  waiting_since: string; messages: WaMessage[];
};

/** A last message that closes the chat ("ok", "thanks", "got it", a thumbs up): nothing to answer. */
const CLOSER = /^(ok(ay)?|k|thanks?( you)?( so much)?|thank u|ty|cheers|got( )?(it|ya|cha)|gotya|noted|perfect|great|cool|sure|will do|no problem|np|👍|🙏|👌|✅)[\s.!👍🙏😊🙂]*$/iu;

export function isCloser(text: string): boolean {
  const t = text.trim();
  return !t || (t.length <= 30 && CLOSER.test(t));
}

/** Their messages since Alex last wrote, oldest first, at most `max` (the newest kept), each cut to `chars`. */
export function sinceLastReply(rows: { at: string; inbound: boolean; text: string | null; file: boolean }[], max = 5, chars = 1000): WaMessage[] {
  const sorted = [...rows].sort((a, b) => a.at.localeCompare(b.at));
  const lastOut = sorted.map((r) => r.inbound).lastIndexOf(false);
  return sorted.slice(lastOut + 1).filter((r) => r.inbound && ((r.text ?? "").trim() || r.file))
    .slice(-max).map((r) => ({ at: r.at, text: (r.text ?? "").trim().slice(0, chars), file: r.file }));
}

/** Whole days between two instants (for "waiting 6 days"). */
export const daysBetween = (from: string, now: Date) => Math.max(0, Math.floor((now.getTime() - Date.parse(from)) / 86_400_000));
