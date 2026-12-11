import type { CSSProperties } from "react";

export type ChatSender = { name: string; email?: string };

const KNOWN: Record<string, string> = { ari: "Ar", alex: "A", sean: "S" };

/** Ari is "Ar", Alex is "A", Sean is "S"; anyone else gets their first letter. */
export function senderInitials(sender: ChatSender): string {
  const first = (sender.name || sender.email || "").trim().split(/[\s@.]+/)[0]?.toLowerCase() ?? "";
  const emailFirst = (sender.email ?? "").split("@")[0]?.split(/[._+-]/)[0]?.toLowerCase() ?? "";
  return KNOWN[first] ?? KNOWN[emailFirst] ?? (first || emailFirst).slice(0, 1).toUpperCase();
}

const style: CSSProperties = { background: "var(--color-user-bubble)", color: "var(--color-user-bubble-text)" };

export function SenderAvatar({ sender }: { sender: ChatSender }) {
  const initials = senderInitials(sender);
  if (!initials) {return null;}
  return <span aria-label={sender.name || sender.email} title={sender.name || sender.email} data-sender-avatar
    className="mb-0.5 inline-flex h-5 w-5 shrink-0 select-none items-center justify-center rounded-full text-[10px] font-semibold leading-none" style={style}>{initials}</span>;
}
