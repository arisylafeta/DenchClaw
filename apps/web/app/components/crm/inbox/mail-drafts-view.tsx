"use client";

import { useEffect, useState, type KeyboardEvent, type MouseEvent } from "react";
import { Trash2 } from "lucide-react";
import type { MailDraftListRow } from "@/lib/mail-types";
import { Loading } from "../../ui/shimmer";
import { MailLine, MailLineSkeleton } from "./mail-line";
import styles from "./mail.module.css";

export const confirmDeleteDraft = (subject: string) => window.confirm(`Delete the draft "${subject}"? This can't be undone.`);

/** Deletes an unsent draft (ask with confirmDeleteDraft first). Resolves to the error message, or null when it is gone. */
export async function deleteDraft(id: string): Promise<string | null> {
  try {
    const res = await fetch(`/api/mail/drafts/${encodeURIComponent(id)}`, { method: "DELETE" });
    if (res.ok || res.status === 404) {return null;}
    const body = await res.json().catch(() => null) as { error?: string } | null;
    return body?.error ?? "Could not delete the draft.";
  } catch { return "Could not delete the draft."; }
}

/** Prepared drafts waiting for review. Opening one shows it in the content panel. */
export function MailDraftsView({ query, onOpenDraft }: { query: string; onOpenDraft?: (id: string, title: string) => void }) {
  const [rows, setRows] = useState<MailDraftListRow[]>([]);
  const [state, setState] = useState<"loading" | "ready" | "error">("loading");
  const [error, setError] = useState<string | null>(null);
  const [deleting, setDeleting] = useState<string | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    setState("loading");
    setError(null);
    void fetch(`/api/mail/drafts?${query}`, { signal: controller.signal })
      .then(async (res) => {
        if (!res.ok) {throw new Error(`HTTP ${res.status}`);}
        const page = (await res.json()) as { items: MailDraftListRow[] };
        if (!controller.signal.aborted) {setRows(page.items); setState("ready");}
      })
      .catch(() => { if (!controller.signal.aborted) {setState("error");} });
    return () => controller.abort();
  }, [query]);
  async function remove(event: MouseEvent | KeyboardEvent, row: MailDraftListRow, title: string) {
    event.stopPropagation();
    event.preventDefault();
    if (deleting || !confirmDeleteDraft(title)) {return;}
    setDeleting(row.id);
    const result = await deleteDraft(row.id);
    setDeleting(null);
    setError(result);
    if (result === null) {setRows((current) => current.filter((item) => item.id !== row.id));}
  }
  return <div className="text-[13px]">
    {state === "loading" && <Loading label="Loading drafts…">{Array.from({ length: 8 }, (_, i) => <MailLineSkeleton key={i} index={i} />)}</Loading>}
    {state === "error" && <p role="alert" className="px-8 py-6" style={{ color: "var(--color-error)" }}>Could not load drafts.</p>}
    {error && <p role="alert" className="px-4 py-2 text-[12px]" style={{ color: "var(--color-error)" }}>{error}</p>}
    {state === "ready" && !rows.length && <p className="px-8 py-8" style={{ color: "var(--color-text-muted)" }}>No drafts waiting. Ask mailvin to prepare one.</p>}
    <ul>{rows.map((row) => {
      const title = row.subject || "(No subject)";
      const to = row.to_emails.join(", ") || "no recipient";
      // Only what this user may delete: not campaign drafts, Relay drafts or someone else's.
      const actions = row.can_delete
        ? <span role="button" tabIndex={-1} aria-label={`Delete draft: ${title}`} title="Delete draft"
            onClick={(event) => void remove(event, row, title)}
            className={`inline-flex h-5 w-5 cursor-pointer items-center justify-center rounded transition-opacity hover:bg-[var(--color-surface-hover)] hover:text-[var(--color-error)] ${deleting === row.id ? "opacity-100" : "opacity-0 group-hover:opacity-100"}`}
            style={{ color: "var(--color-text-muted)" }}>
            {deleting === row.id ? <span className="block h-3 w-3 animate-spin rounded-full border-2 border-current border-t-transparent" aria-hidden /> : <Trash2 size={12} aria-hidden />}
          </span>
        : null;
      return <li key={row.id}>
        <MailLine id={row.id} prefix="To:" name={to} email={row.to_emails[0] ?? null} subject={title} snippet={row.body_preview} at={row.created_at}
          label={`Open draft: ${title}`} onOpen={() => onOpenDraft?.(row.id, title)} actions={actions}
          tag={row.identity_key ? <span className={styles.chip} title={`From ${row.identity_key}`}>{row.identity_key}</span> : null} />
      </li>;
    })}</ul>
  </div>;
}
