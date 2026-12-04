"use client";
import { startVisiblePoll } from "@/lib/visible-poll";
import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useConversationNotifications } from "@/lib/hermes-chat/use-conversation-notifications";
import { closeHermesEventsClient } from "@/lib/hermes-chat/events-client";
import { applyLiveStatus, subscribeLiveStatus, type LiveStatusState } from "@/lib/hermes-chat/live-status";
import { applyChatView, automation, canViewConversation, conversationChannel, DEFAULT_VIEW, filterConversations, messagingConversation, parseChatView, type ChatView, type HermesConversation } from "@/lib/hermes-conversations";
import { ArrowDownUp, SlidersHorizontal, ChevronRight, MessageCircle, Users, Pin, PinOff, Clock3, Hash, Pencil, Copy, MoreVertical, Share2, Trash2 } from "lucide-react";
import { FaDiscord, FaWhatsapp } from "react-icons/fa";
import { DropdownMenu, DropdownMenuTrigger, DropdownMenuContent, DropdownMenuGroup, DropdownMenuLabel, DropdownMenuItem, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuCheckboxItem, DropdownMenuSeparator } from "@/app/components/ui/dropdown-menu";
import { motion } from "framer-motion";
import { ProfileAvatar } from "./profile-avatar";
import { botEntries, botConfig, isBotChat, botName, mainSession, startsFreshChat, type BotEntry } from "@/lib/hermes-bots";
import { useConversationReorderMotion } from "./use-conversation-reorder-motion";
import styles from "./hermes-conversations.module.css";

type Listing = { userId: string; backend: string; transport?: "gateway" | "sse"; sessions: HermesConversation[]; profiles: string[]; warnings: string[]; groupsAvailable: boolean };
export type NewChatMode = "solo" | "group";
export type ChatStatus = "running" | "awaiting" | "background" | "done" | "idle";
const SEEN_KEY = "hermes-chats-seen";
/** Sidebar sections the filter menu can switch off. */
const SECTION_FILTERS = [{ key: "pinned", label: "Pinned" }, { key: "bots", label: "Bots" }, { key: "mine", label: "My chats" }, { key: "shared", label: "Shared" }, { key: "group", label: "Groups" }];
const VIEW_KEY = "hermes-chats-view";
const ALIAS_KEY = "hermes-chats-aliases";
const PROFILE_FILTER_KEY = "hermes-chats-profile-filter";
const ROW = 44;
const SECTION_MIN = 40 + ROW;
const DEFAULT_SECTION_HEIGHT = 4 * ROW;
// My chats always keeps at least a third of the sidebar on short screens.
const FLEX_MIN = `max(${SECTION_MIN}px, 35%)`;
const clampHeight = (px: number) => Math.round(Math.min(2000, Math.max(ROW, px)));
function loadView(userId?: string): ChatView {
  try {
    return parseChatView(JSON.parse(localStorage.getItem(`${VIEW_KEY}:${userId}`) || "null"));
  } catch { /* Unavailable or invalid storage uses the default view. */ }
  return DEFAULT_VIEW;
}
async function jsonResponse(response: Response) {
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || "Hermes request failed");
  return data;
}
function loadSeen(userId: string): Record<string, number> {
  try {
    const value = JSON.parse(localStorage.getItem(`${SEEN_KEY}:${userId}`) || "{}");
    return value && typeof value === "object" && !Array.isArray(value) ? Object.fromEntries(Object.entries(value).filter((entry): entry is [string, number] => typeof entry[1] === "number" && Number.isFinite(entry[1]))) : {};
  } catch { return {}; }
}
export function formatChatDate(ms: number, now = new Date()) {
  if (!ms) return "";
  const date = new Date(ms);
  if (date.toDateString() === now.toDateString()) return date.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
  return date.toLocaleDateString(undefined, date.getFullYear() === now.getFullYear() ? { day: "numeric", month: "short" } : { day: "numeric", month: "short", year: "numeric" });
}
export function useHermesConversations() {
  const [listing, setListing] = useState<Listing | null>(null);
  const [live, setLive] = useState<LiveStatusState | null>(null);
  const [filter, setFilter] = useState<string | null>(null);
  const account = useRef<string | null>(null);
  /** undefined until the first listing settles; null when the server verified no account; afterwards the last verified user, kept through transient failures. */
  const [accountId, setAccountId] = useState<string | null | undefined>(undefined);
  const generation = useRef(0);
  const reloadSequence = useRef(0);
  const [sharingKey, setSharingKey] = useState<string | null>(null);
  const sharingPending = useRef(false);
  const updateFilter = useCallback((profile: string | null) => {
    setFilter(profile);
    if (account.current) try { localStorage.setItem(`${PROFILE_FILTER_KEY}:${account.current}`, JSON.stringify(profile)); } catch { /* Storage unavailable. */ }
  }, []);
  const [selected, setSelected] = useState<HermesConversation | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [lastCreatedKey, setLastCreatedKey] = useState<string | null>(null);
  const [dialog, setDialog] = useState<NewChatMode | null>(null);
  const [seen, setSeen] = useState<Record<string, number>>({});
  const [aliases, setAliases] = useState<Record<string, string>>({});
  // False until the first listing request settles; separates "still asking" from "not a Hermes backend".
  const [ready, setReady] = useState(false);
  const newChat = useCallback((mode: NewChatMode = "solo") => setDialog(mode), []);
  const closeDialog = useCallback(() => setDialog(null), []);
  const clear = useCallback(() => setSelected(null), []);
  const [pins, setPins] = useState<string[]>([]);
  const botOpening = useRef(false);
  const reload = useCallback(async () => {
    const sequence = ++reloadSequence.current;
    try {
      const response = await fetch("/api/hermes/conversations");
      if (sequence !== reloadSequence.current) return;
      if (response.status === 401 || response.status === 403) {
        closeHermesEventsClient(); account.current = null; generation.current++;
        setAccountId(null); setListing(null); setSelected(null); setPins([]); setSeen({}); setAliases({}); setFilter(null);
        setDialog(null); setLastCreatedKey(null); setCreating(false); setSharingKey(null); sharingPending.current = false;
      }
      const data = await jsonResponse(response);
      if (sequence !== reloadSequence.current) return;
      if (typeof data.userId !== "string" || !data.userId) throw new Error("Chat access could not be verified");
      if (account.current !== data.userId) {
        // A stream opened for the previous account must not carry the new account's chats.
        if (account.current !== null) closeHermesEventsClient();
        account.current = data.userId; generation.current++; setAccountId(data.userId);
        setSelected(null); setPins([]); setSeen(loadSeen(data.userId)); setAliases({}); setFilter(null);
        setDialog(null); setLastCreatedKey(null); setCreating(false); setSharingKey(null); sharingPending.current = false;
        try {
          const aliases = JSON.parse(localStorage.getItem(`${ALIAS_KEY}:${data.userId}`) || "{}");
          if (aliases && typeof aliases === "object" && !Array.isArray(aliases)) setAliases(Object.fromEntries(Object.entries(aliases).filter(([, v]) => typeof v === "string" && v.length <= 200)) as Record<string, string>);
          const filter = JSON.parse(localStorage.getItem(`${PROFILE_FILTER_KEY}:${data.userId}`) || "null");
          if (typeof filter === "string") setFilter(filter);
        } catch { /* Account starts with clean local state. */ }
      }
      if (data.backend === "hermes") {
        setListing(data);
        setSelected(current => current ? data.sessions.find((row: HermesConversation) => row.key === current.key && canViewConversation(row, data.userId)) ?? null : null);
      }
      setError(null);
      // Pins are per signed-in user on the server; a failed read keeps the last known set.
      try {
        const saved = await (await fetch("/api/hermes/pins")).json();
        if (sequence === reloadSequence.current && Array.isArray(saved?.pins)) setPins(saved.pins.filter((id: unknown) => typeof id === "string"));
      } catch { /* Keep the previous pins. */ }
    } catch (e) { if (sequence === reloadSequence.current) { generation.current++; setListing(null); setSelected(null); setPins([]); setAccountId(current => current === undefined ? null : current); setError(e instanceof Error ? e.message : "Could not load chats"); } }
    finally { setReady(true); }
  }, []);
  // A listing can take longer than the refresh period under load. Each reload supersedes the previous one, so a tick that
  // started a new request while one was still running meant no listing ever settled and the chat fell back to the retired
  // transport. Ticks therefore skip while a request is in flight.
  useEffect(() => {
    let running = false;
    const run = () => { if (running) return; running = true; void reload().finally(() => { running = false; }); };
    // Working/blocked flags arrive live from the status stream; this slower pass refreshes titles, order, background and new chats.
    // It only runs while the tab is visible: the listing is large (hundreds of KB) and hidden tabs never need it.
    const stopPoll = startVisiblePoll(run, { everyMs: 45_000 });
    const stopLive = subscribeLiveStatus({ onState: setLive, onSettled: run });
    return () => { stopPoll(); stopLive(); };
  }, [reload]);

  // Chats first seen are baselined as read; later activity in a chat you are not viewing shows as "done".
  useEffect(() => {
    if (!listing) return;
    setSeen((prev) => {
      const next = { ...prev };
      for (const row of listing.sessions) if (next[row.key] === undefined || selected?.key === row.key) next[row.key] = Math.max(next[row.key] ?? 0, row.updatedAt);
      if (JSON.stringify(next) === JSON.stringify(prev)) return prev;
      try { localStorage.setItem(`${SEEN_KEY}:${listing.userId}`, JSON.stringify(next)); } catch { /* Storage unavailable: unread dots reset on reload. */ }
      return next;
    });
  }, [listing, selected?.key]);
  // Opening a chat (and new activity in the open one) moves the server read watermark, so the dot clears on every device.
  const markedRead = useRef(new Map<string, number>());
  const openRow = listing?.sessions.find((row) => row.key === selected?.key);
  useEffect(() => {
    // Unread rows, and Bot Chats never tracked before, start or move the watermark; read and untracked chats cost no request.
    if (!openRow || openRow.kind !== "solo" || automation(openRow) || !(openRow.unread === true || (openRow.unread === undefined && isBotChat(openRow)))) return;
    if (markedRead.current.get(openRow.key) === openRow.updatedAt) return;
    markedRead.current.set(openRow.key, openRow.updatedAt);
    void fetch(`/api/hermes/conversations/${encodeURIComponent(openRow.key)}`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ read: true }) }).catch(() => markedRead.current.delete(openRow.key));
  }, [openRow?.key, openRow?.updatedAt, openRow?.unread]);
  const liveSessions = useMemo(() => listing ? applyLiveStatus(listing.sessions, live) : undefined, [listing, live]);
  useConversationNotifications(liveSessions, selected?.key);
  const select = (row: HermesConversation) => { if (!canViewConversation(row, account.current)) return; setSelected(row); setDialog(null); setError(null); };
  /** Opens a conversation that is not in the listing (deep link, old chat). Resolves false when it cannot be loaded. */
  const selectKey = useCallback(async (key: string): Promise<boolean> => {
    const token = generation.current;
    setSelected(null);
    try {
      const data = await jsonResponse(await fetch(`/api/hermes/conversations/${encodeURIComponent(key)}`));
      if (token !== generation.current || (!data.conversation || !canViewConversation(data.conversation, account.current))) return false;
      setSelected(data.conversation); setDialog(null); setError(null);
      return true;
    } catch { return false; }
  }, []);
  const create = async (profiles: string[]): Promise<HermesConversation | null> => {
    if (creating) return null;
    const token = generation.current;
    setCreating(true); setError(null);
    try {
      const data = await jsonResponse(await fetch("/api/hermes/conversations", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ profiles }) }));
      if (token !== generation.current) return null;
      setLastCreatedKey(data.conversation.key);
      select(data.conversation); await reload();
      return data.conversation as HermesConversation;
    } catch (e) { if (token === generation.current) setError(e instanceof Error ? e.message : "Could not create chat"); return null; }
    finally { if (token === generation.current) setCreating(false); }
  };
  const rename = async (row: HermesConversation, title: string) => {
    const token = generation.current;
    if (!row.access?.canWrite) return false;
    const next = title.trim();
    if (!next || next === row.title) return true;
    if (messagingConversation(row)) {
      const updated = { ...aliases, [row.key]: next.slice(0, 200) };
      setAliases(updated);
      try { localStorage.setItem(`${ALIAS_KEY}:${account.current}`, JSON.stringify(updated)); } catch { /* In-memory rename still works. */ }
      return true;
    }
    try {
      const data = await jsonResponse(await fetch(`/api/hermes/conversations/${encodeURIComponent(row.key)}`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ title: next }) }));
      if (token !== generation.current) return false;
      setSelected((current) => current?.key === row.key ? data.conversation : current);
      await reload();
      return true;
    } catch (e) { if (token === generation.current) setError(e instanceof Error ? e.message : "Could not rename chat"); return false; }
  };
  const setPinned = useCallback(async (key: string, pinned: boolean) => {
    const token = generation.current;
    const previous = pins;
    setPins(pinned ? [...new Set([...previous, key])] : previous.filter((id) => id !== key));
    try {
      const response = await fetch("/api/hermes/pins", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ key, pinned }) });
      const data = await response.json();
      if (!response.ok || !Array.isArray(data.pins)) throw new Error(data?.error === "chat_not_found" ? "That chat no longer exists" : "Could not update pin");
      if (token === generation.current) setPins(data.pins);
    } catch (e) { if (token === generation.current) { setPins(previous); setError(e instanceof Error ? e.message : "Could not update pin"); } }
  }, [pins]);
  const setVisibility = async (row: HermesConversation, visibility: "private" | "team") => {
    if (!row.access?.canShare || row.access.ownerId !== account.current || sharingPending.current) return false;
    const token = generation.current;
    sharingPending.current = true; setSharingKey(row.key); setError(null);
    try {
      await jsonResponse(await fetch(`/api/hermes/conversations/${encodeURIComponent(row.key)}/sharing`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ visibility }) }));
      if (token !== generation.current) return false;
      // Verify the exact target, rather than making an optimistic privacy claim.
      const data = await jsonResponse(await fetch(`/api/hermes/conversations/${encodeURIComponent(row.key)}/sharing`));
      if (token !== generation.current) return false;
      if (data.access?.visibility !== visibility) throw new Error("Sharing change could not be verified");
      reloadSequence.current++; // Discard a listing started before the verified sharing change.
      setListing(current => current ? { ...current, sessions: current.sessions.map(item => item.key === row.key ? { ...item, access: data.access } : item) } : current);
      setSelected(current => current?.key === row.key ? { ...current, access: data.access } : current);
      return true;
    } catch (e) { if (token === generation.current) setError(e instanceof Error ? e.message : "Could not update sharing"); return false; }
    finally { if (token === generation.current) { sharingPending.current = false; setSharingKey(null); } }
  };
  /** Single bots continue their main session (created on first open, shared with the team when the bot is shared); multi bots start a new chat. */
  const openBot = async (profile: string) => {
    if (botOpening.current) return;
    const config = botConfig(profile);
    // Every bot with a canonical Bot Chat opens it; a single bot without one continues/creates its main chat.
    const main = mainSession(listing?.sessions ?? [], profile, account.current);
    if (main) { select(main); return; }
    botOpening.current = true;
    try {
      const row = await create([profile]);
      if (row && config.mode === "single" && config.scope === "shared") await setVisibility(row, "team");
    } finally { botOpening.current = false; }
  };
  /** The server withdrew access: forget the row, selection, pin, unread marker and rename, and discard listings already in flight. */
  const revoke = useCallback((key: string) => {
    const owner = account.current;
    setListing(current => current ? { ...current, sessions: current.sessions.filter(row => row.key !== key) } : current);
    setSelected(current => current?.key === key ? null : current);
    setPins(current => current.filter(id => id !== key));
    const without = (record: Record<string, unknown>) => Object.fromEntries(Object.entries(record).filter(([id]) => id !== key));
    setSeen(current => {
      if (!Object.hasOwn(current, key)) { return current; }
      const next = without(current) as Record<string, number>;
      if (owner) { try { localStorage.setItem(`${SEEN_KEY}:${owner}`, JSON.stringify(next)); } catch { /* Storage unavailable. */ } }
      return next;
    });
    setAliases(current => {
      if (!Object.hasOwn(current, key)) { return current; }
      const next = without(current) as Record<string, string>;
      if (owner) { try { localStorage.setItem(`${ALIAS_KEY}:${owner}`, JSON.stringify(next)); } catch { /* Storage unavailable. */ } }
      return next;
    });
    void reload();
  }, [reload]);
  const display = useCallback((row: HermesConversation) => messagingConversation(row) && Object.hasOwn(aliases, row.key) ? { ...row, title: aliases[row.key] } : row, [aliases]);
  const displayListing = useMemo(() => listing && liveSessions ? { ...listing, sessions: liveSessions.map(display) } : null, [listing, liveSessions, display]);
  const displaySelected = useMemo(() => selected ? display(selected) : null, [selected, display]);
  return { enabled: listing?.backend === "hermes", ready, listing: displayListing, filter, setFilter: updateFilter, selected: displaySelected,
    forget: (key: string) => { if (selected?.key === key) setSelected(null); void reload(); },
    sharingKey, setVisibility, seen, pins, setPinned, error, creating, lastCreatedKey, dialog, newChat, closeDialog, clear, select, selectKey, create, openBot, rename, reload, revoke, userId: listing?.userId ?? null, accountId };
}
export type HermesChatsController = ReturnType<typeof useHermesConversations>;
/** Awaiting human input outranks running; background = only subagents work; done means unseen output. */
export function chatStatus(row: HermesConversation, chats: Pick<HermesChatsController, "seen" | "selected">, streaming = false, awaiting = false, background = false): ChatStatus {
  if (awaiting || row.blocked) return "awaiting";
  if (streaming || row.working === true) return "running";
  if (background || row.background === true) return "background";
  // The server watermark decides when the chat has one; browsers fall back to their own seen map.
  if (chats.selected?.key !== row.key && (row.unread ?? row.updatedAt > (chats.seen[row.key] ?? row.updatedAt))) return "done";
  return "idle";
}
/** Work states that count as activity when they change. Reading a chat (done -> idle) is not activity. */
const workState = (status: ChatStatus) => status === "done" ? "idle" : status;
const DOT: Record<Exclude<ChatStatus, "idle">, { className: string; label: string }> = {
  running: { className: "bg-green-500 motion-safe:animate-pulse", label: "Running" },
  awaiting: { className: "bg-amber-500", label: "Needs your attention" },
  background: { className: "bg-[var(--color-chat-sidebar-muted)] opacity-60", label: "Subagents working" },
  done: { className: "bg-blue-500", label: "New activity" },
};
export function StatusDot({ status }: { status: ChatStatus }) {
  if (status === "idle") return null;
  return <span role="img" aria-label={DOT[status].label} title={DOT[status].label} className={`h-2 w-2 shrink-0 rounded-full ${DOT[status].className}`} />;
}
export function ParticipantIcons({ row, working = false }: { row: HermesConversation; working?: boolean }) {
  return <span className="inline-flex shrink-0 -space-x-1.5" aria-label={`Participants: ${row.participants.map((p) => p.name).join(", ")}`}>
    {row.participants.slice(0, 2).map((p, index) => <span key={p.memberId || p.profile} className="inline-flex" style={{ zIndex: row.participants.length - index }} title={p.name}><ProfileAvatar name={p.profile} className={row.participants.length > 1 ? "h-5 w-5" : "h-6 w-6"} working={working} /></span>)}
  </span>;
}
/** The Grok bot mark: a round body with two slanted eyes cut out, drawn in the current text colour. */
function BotMark() {
  return <svg width={12} height={12} viewBox="0 0 24 24" aria-hidden="true" className="shrink-0">
    <mask id="bot-mark-eyes"><rect width="24" height="24" fill="#fff" /><rect x="13.2" y="6.2" width="2.2" height="5" rx="1.1" transform="rotate(-28 14.3 8.7)" fill="#000" /><rect x="17" y="5.6" width="1.8" height="4.6" rx="0.9" transform="rotate(-28 17.9 7.9)" fill="#000" /></mask>
    <circle cx="12" cy="12" r="10" fill="currentColor" mask="url(#bot-mark-eyes)" />
  </svg>;
}
function SourceIcon({ source }: { source: string }) {
  if (source === "bots") return <BotMark />;
  const Icon = source === "discord" ? FaDiscord : source === "whatsapp" ? FaWhatsapp : source === "group" || source === "shared" ? Users : source === "pinned" ? Pin : source === "automation" ? Clock3 : source === "chats" || source === "mine" ? MessageCircle : Hash;
  return <Icon size={12} aria-hidden="true" className="shrink-0" />;
}
function RenameInput({ initial, onSubmit, onCancel }: { initial: string; onSubmit: (title: string) => Promise<boolean>; onCancel: () => void }) {
  const [value, setValue] = useState(initial);
  const done = useRef(false);
  const submit = async () => { if (done.current) return; done.current = true; if (!(await onSubmit(value))) done.current = false; };
  return <input autoFocus aria-label="Chat title" value={value} maxLength={200} onChange={(e) => setValue(e.target.value)} onFocus={(e) => e.currentTarget.select()}
    onClick={(e) => e.stopPropagation()} onBlur={() => void submit()}
    onKeyDown={(e) => { if (e.key === "Enter") void submit(); else if (e.key === "Escape") { done.current = true; onCancel(); } }}
    className="w-full rounded border border-[var(--color-border)] bg-transparent px-1 text-xs font-medium" />;
}
export function HermesConversationList({ chats, workingKeys, awaitingKeys, backgroundKeys, onOpen, onDelete }: { chats: HermesChatsController; onDelete?: (sessionId: string) => void | Promise<void>; workingKeys?: Set<string>; awaitingKeys?: Set<string>; backgroundKeys?: Set<string>; onOpen?: () => void }) {
  const [query, setQuery] = useState("");
  // The list holds only the newest chats per profile; a search also asks the server's index so older chats and chats whose messages match are found.
  const [found, setFound] = useState<{ query: string; rows: HermesConversation[]; done: boolean } | null>(null);
  useEffect(() => {
    const text = query.trim();
    if (!text || !chats.enabled) { setFound(null); return; }
    let live = true;
    // Message text is searched over the last day first, then the last week; titles match everywhere in both.
    const timer = setTimeout(() => {
      void (async () => {
        for (const scope of ["day", "week"] as const) {
          try {
            const data = await (await fetch(`/api/hermes/conversations?q=${encodeURIComponent(text)}&scope=${scope}`)).json();
            if (!live) { return; }
            const rows: HermesConversation[] = Array.isArray(data?.sessions) ? data.sessions : [];
            setFound({ query: text, rows, done: scope === "week" || !Array.isArray(data?.sessions) });
            if (!Array.isArray(data?.sessions)) { return; }
          } catch { if (live) { setFound((current) => current && { ...current, done: true }); } return; }
        }
      })();
    }, 250);
    return () => { live = false; clearTimeout(timer); };
  }, [query, chats.enabled]);
  const searching = Boolean(query.trim()) && chats.enabled && !(found && found.query === query.trim() && found.done);
  const listed = chats.listing?.sessions ?? [];
  const rows = filterConversations(found && found.query === query.trim() ? [...listed, ...found.rows.filter(row => !listed.some(known => known.key === row.key))] : listed, chats.filter);
  const [renaming, setRenaming] = useState<string | null>(null);
  const renamingNext = useRef(false);
  const [view, setView] = useState<ChatView>(DEFAULT_VIEW);
  useEffect(() => { setView(loadView(chats.listing?.userId)); setQuery(""); setRenaming(null); }, [chats.listing?.userId]);
  const updateView = (next: ChatView) => {
    setView(next);
    try { localStorage.setItem(`${VIEW_KEY}:${chats.listing?.userId}`, JSON.stringify(next)); } catch { /* Keep filtering usable without storage. */ }
  };
  const userId = chats.listing?.userId;
  // A single bot's main session lives on its Bots row, never as a separate chat.
  const allBots = botEntries(chats.listing?.profiles ?? [], listed, userId);
  const mainKeys = new Set(allBots.flatMap((entry) => entry.main ? [entry.main.key] : []));
  const needle = query.trim().toLowerCase();
  const bots = chats.ready ? allBots.filter((entry) => (!chats.filter || entry.profile === chats.filter) && (!needle || entry.profile.toLowerCase().includes(needle) || botName(entry.profile).toLowerCase().includes(needle))) : [];
  const result = applyChatView(rows.filter((row) => !mainKeys.has(row.key)), { ...view, pins: chats.pins ?? [] }, query, new Date(), userId, found && found.query === query.trim() ? new Set(found.rows.map(row => row.key)) : undefined);
  const [liveHeights, setLiveHeights] = useState<Record<string, number> | null>(null);
  const bodies = useRef(new Map<string, HTMLDivElement>());
  const reorderMotion = useConversationReorderMotion(result.sections, JSON.stringify([view, chats.pins, query, chats.filter, chats.ready]));

  const serverPins = chats.pins ?? [];
  const togglePin = (key: string) => void chats.setPinned(key, !serverPins.includes(key));
  const toggleSection = (key: string) => updateView({ ...view, collapsed: view.collapsed?.includes(key) ? view.collapsed.filter((id) => id !== key) : [...(view.collapsed ?? []), key] });
  const statusOf = (row: HermesConversation) => chatStatus(row, chats, workingKeys?.has(row.key), awaitingKeys?.has(row.key), backgroundKeys?.has(row.key));
  // Newest activity first. A chat starting, finishing or needing you counts as activity at the moment it changes,
  // so rows move only when something happens, never because you opened them.
  const changedAt = useRef(new Map<string, { state: string; at: number }>());
  const activityOf = (row: HermesConversation) => {
    const state = workState(statusOf(row)), seen = changedAt.current.get(row.key);
    if (!seen) { changedAt.current.set(row.key, { state, at: 0 }); return row.updatedAt; }
    if (seen.state !== state) { seen.state = state; seen.at = Date.now(); }
    return Math.max(row.updatedAt, seen.at);
  };
  const byActivity = <T,>(items: T[], rowOf: (item: T) => HermesConversation | null) => items.map((item, index) => { const row = rowOf(item); return { item, index, at: row ? activityOf(row) : -1 }; })
    .sort((a, b) => b.at - a.at || a.index - b.index).map(({ item }) => item);
  const renderRow = (row: HermesConversation) => {
    const status = statusOf(row);
    const pinned = serverPins.includes(row.key);
    const PinIcon = pinned ? PinOff : Pin;
    return <motion.div key={row.key} {...reorderMotion} data-conversation-key={row.key} data-status={status} data-selected={chats.selected?.key === row.key} className={`${styles.conversationRow} relative flex min-w-0 items-center rounded-lg ${status === "running" ? styles.running : ""}`}>
      <span className={`${styles.rowAvatar} flex h-11 w-11 shrink-0 items-center justify-center`}>{messagingConversation(row) ? <SourceIcon source={row.source!} /> : <ParticipantIcons row={row} working={status === "running"} />}</span>
      <div className="min-w-0 flex-1">
        {renaming === row.key ? <RenameInput initial={row.title} onCancel={() => setRenaming(null)} onSubmit={async (title) => { const ok = await chats.rename(row, title); if (ok) setRenaming(null); return ok; }} /> :
        <button type="button" aria-label={`Open ${row.title}`} title={row.title} onClick={() => { chats.select(row); onOpen?.(); }} onDoubleClick={() => { if (row.access?.canWrite) setRenaming(row.key); }} aria-current={chats.selected?.key === row.key ? "true" : undefined} className="block min-h-11 w-full min-w-0 touch-manipulation rounded-md py-1.5 text-left focus-visible:outline focus-visible:outline-2">
          <span className="block truncate text-[12px] font-medium">{row.title}</span>
          <span className="block truncate text-[9px] text-[var(--color-chat-sidebar-muted)]">{[formatChatDate(row.updatedAt), view.sortBy === "project" ? row.project || "No project" : "", row.access?.visibility === "team" ? conversationChannel(row).label : "Private", automation(row) ? "read-only" : ""].filter(Boolean).join(" · ")}</span>
        </button>}
      </div>
      <span className="ml-1 flex w-3 shrink-0 justify-center"><StatusDot status={status} /></span>
      <button type="button" aria-label={`${pinned ? "Unpin" : "Pin"} ${row.title}`} title={pinned ? "Unpin chat" : "Pin chat"} aria-pressed={pinned} onClick={() => togglePin(row.key)} className={`${styles.rowPin} flex h-11 w-11 shrink-0 items-center justify-center rounded-md text-[var(--color-chat-sidebar-muted)] focus-visible:outline focus-visible:outline-2`}><PinIcon size={15} aria-hidden="true" /></button>
      {renaming !== row.key && <DropdownMenu>
        <DropdownMenuTrigger aria-label={`More options for ${row.title}`} title="More options" className={`${styles.rowRename} flex h-11 w-11 shrink-0 items-center justify-center rounded-md text-[var(--color-chat-sidebar-muted)] focus-visible:outline focus-visible:outline-2`}><MoreVertical size={14} aria-hidden="true" /></DropdownMenuTrigger>
        <DropdownMenuContent align="end" side="bottom" finalFocus={() => { if (!renamingNext.current) return true; renamingNext.current = false; return false; }}>
          {row.access?.canWrite && <DropdownMenuItem onSelect={() => { renamingNext.current = true; setRenaming(row.key); }}><Pencil size={14} aria-hidden="true" />{messagingConversation(row) ? "Rename in this browser" : "Rename"}</DropdownMenuItem>}
          {row.access?.canShare && row.access.ownerId === chats.listing?.userId && <DropdownMenuItem disabled={!!chats.sharingKey} onSelect={() => { if (row.access?.visibility === "private" && !window.confirm("Share this chat with the team? This reveals its full history to the team.")) return; void chats.setVisibility(row, row.access?.visibility === "team" ? "private" : "team"); }}><Share2 size={14} aria-hidden="true" />{chats.sharingKey === row.key ? "Updating sharing…" : row.access.visibility === "team" ? "Make private" : "Share"}</DropdownMenuItem>}
          <DropdownMenuItem onSelect={() => { void navigator.clipboard?.writeText(row.id); }}><Copy size={14} aria-hidden="true" />Copy ID</DropdownMenuItem>
          {onDelete && row.access?.canDelete === true && <DropdownMenuItem onSelect={() => { if (!window.confirm(`Delete "${row.title}" permanently? This deletes the session and its history and cannot be undone.`)) return; void onDelete(row.key); }}><Trash2 size={14} aria-hidden="true" />Delete</DropdownMenuItem>}
        </DropdownMenuContent>
      </DropdownMenu>}
    </motion.div>;
  };
  const renderBot = ({ profile, config, main }: BotEntry) => {
    const botPinned = !!main && serverPins.includes(main.key);
    const BotPinIcon = botPinned ? PinOff : Pin;
    const status = main ? statusOf(main) : "idle";
    const selected = !!main && chats.selected?.key === main.key;
    const single = config.mode === "single" || !!main;
    return <div key={profile} data-bot={profile} data-bot-mode={config.mode} data-status={status} data-selected={selected} className={`${styles.conversationRow} relative flex min-w-0 items-center rounded-lg ${status === "running" ? styles.running : ""}`}>
      <span className="flex h-11 w-11 shrink-0 items-center justify-center"><ProfileAvatar name={profile} className="h-6 w-6" working={status === "running"} /></span>
      <button type="button" aria-label={single ? `Open ${botName(profile)}` : `New chat with ${botName(profile)}`} title={single ? botName(profile) : `New chat with ${botName(profile)}`} disabled={chats.creating} onClick={() => { void chats.openBot(profile); onOpen?.(); }} aria-current={selected ? "true" : undefined} className="block min-h-11 min-w-0 flex-1 touch-manipulation rounded-md py-1.5 text-left focus-visible:outline focus-visible:outline-2">
        <span className="block truncate text-[12px] font-medium">{botName(profile)}</span>
        {single && main && <span className="block truncate text-[9px] text-[var(--color-chat-sidebar-muted)]">{[formatChatDate(main.updatedAt), main.preview].filter(Boolean).join(" · ")}</span>}
      </button>
      <span className={`ml-1 flex w-3 shrink-0 justify-center ${main ? "" : "mr-3"}`}><StatusDot status={status} /></span>
      {main && <button type="button" aria-label={`${botPinned ? "Unpin" : "Pin"} ${botName(profile)}`} title={botPinned ? "Unpin bot" : "Pin bot"} aria-pressed={botPinned} onClick={() => togglePin(main.key)} className={`${styles.rowPin} flex h-11 w-11 shrink-0 items-center justify-center rounded-md text-[var(--color-chat-sidebar-muted)] focus-visible:outline focus-visible:outline-2`}><BotPinIcon size={15} aria-hidden="true" /></button>}
    </div>;
  };
  // Sections, top to bottom: Pinned, Bots, then the rest. My chats takes the remaining height; the others keep their own.
  const blocks = [...result.sections.map((section) => ({ key: section.key, label: section.label ?? "", count: section.rows.length, rows: section.rows }))];
  // A pinned bot moves from Bots to the Pinned section (its main chat is the pinned key).
  const pinnedBots = bots.filter((entry) => entry.main && serverPins.includes(entry.main.key));
  const unpinnedBots = bots.filter((entry) => !pinnedBots.includes(entry));
  if (pinnedBots.length) {
    const at = blocks.findIndex((b) => b.key === "pinned");
    if (at >= 0) blocks[at] = { ...blocks[at], count: blocks[at].count + pinnedBots.length };
    else blocks.unshift({ key: "pinned", label: "Pinned", count: pinnedBots.length, rows: [] });
  }
  if (unpinnedBots.length) blocks.splice(blocks[0]?.key === "pinned" ? 1 : 0, 0, { key: "bots", label: "Bots", count: unpinnedBots.length, rows: [] });
  // Sections the user turned off in the filter menu (`view.hidden` holds their keys).
  for (let index = blocks.length - 1; index >= 0; index--) if (view.hidden.includes(blocks[index].key)) blocks.splice(index, 1);
  const isOpen = (key: string) => !view.collapsed?.includes(key);
  // Only My chats flexes; when it is collapsed every section keeps its own height.
  const flexKey = blocks.some((b) => b.key === "mine") && isOpen("mine") ? "mine" : undefined;
  const heights = liveHeights ?? view.heights ?? {};
  const commitHeight = (key: string, px: number) => updateView({ ...view, heights: { ...view.heights, [key]: clampHeight(px) } });
  const resizeTarget = (index: number): { key: string; sign: 1 | -1 } | null => {
    const above = blocks[index], below = blocks[index + 1];
    if (!below) return null;
    if (above.key !== flexKey && isOpen(above.key) && above.count) return { key: above.key, sign: 1 };
    if (below.key !== flexKey && isOpen(below.key) && below.count) return { key: below.key, sign: -1 };
    return null;
  };
  // Pointer capture keeps the drag on the handle until release, even outside the window; capture loss ends it.
  const startDrag = (event: React.PointerEvent<HTMLDivElement>, key: string, sign: 1 | -1) => {
    const body = bodies.current.get(key);
    if (!body || event.button !== 0) return;
    const handle = event.currentTarget, pointerId = event.pointerId;
    handle.focus();
    try { handle.setPointerCapture(pointerId); } catch { /* Synthetic events have no active pointer. */ }
    const startY = event.clientY, start = body.offsetHeight;
    let latest = start;
    const move = (e: PointerEvent) => { if (e.pointerId !== pointerId) return; latest = clampHeight(start + sign * (e.clientY - startY)); setLiveHeights((current) => ({ ...(current ?? view.heights ?? {}), [key]: latest })); };
    const end = () => {
      for (const [type, listener] of [["pointermove", move], ["pointerup", end], ["pointercancel", end], ["lostpointercapture", end]] as const) { handle.removeEventListener(type, listener as EventListener); window.removeEventListener(type, listener as EventListener); }
      setLiveHeights(null); if (latest !== start) commitHeight(key, latest);
    };
    for (const target of [handle, window]) { target.addEventListener("pointermove", move as EventListener); target.addEventListener("pointerup", end); target.addEventListener("pointercancel", end); }
    handle.addEventListener("lostpointercapture", end);
  };
  const nudge = (event: React.KeyboardEvent<HTMLDivElement>, key: string, sign: 1 | -1) => {
    if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
    event.preventDefault();
    const body = bodies.current.get(key);
    if (body) commitHeight(key, body.offsetHeight + sign * (event.key === "ArrowDown" ? ROW : -ROW));
  };
  return <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden p-2 text-[var(--color-text)]" aria-label="Hermes conversations">
    <div className="flex items-center gap-1 pb-2">
      <input type="search" aria-label="Search chats" placeholder="Search chats" value={query} onChange={(event) => setQuery(event.target.value)} aria-busy={searching} className="h-9 min-w-0 flex-1 rounded-md border border-[var(--color-border)] bg-[var(--color-bg)] px-2 text-xs focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-1" />
      <DropdownMenu>
        <DropdownMenuTrigger aria-label="Sort and filter chats" title="Sort and filter chats" className="relative flex h-11 w-11 items-center justify-center rounded-md text-[var(--color-chat-sidebar-muted)] hover:bg-[var(--color-surface-hover)] focus-visible:outline focus-visible:outline-2">
          <SlidersHorizontal size={13} aria-hidden="true" />{view.hidden.length > 0 && <span aria-hidden="true" className="absolute right-2 top-2 h-1.5 w-1.5 rounded-full bg-[var(--color-accent)]" />}
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className={styles.filterMenu}>
          <DropdownMenuGroup>
            <DropdownMenuLabel>Sort by</DropdownMenuLabel>
            <DropdownMenuRadioGroup value={view.sortBy ?? "recent"} onValueChange={(value) => updateView({ ...view, sortBy: value === "project" ? "project" : "recent" })}>
              <DropdownMenuRadioItem value="recent">Most recent</DropdownMenuRadioItem>
              <DropdownMenuRadioItem value="project">Project</DropdownMenuRadioItem>
            </DropdownMenuRadioGroup>
          </DropdownMenuGroup>
          <DropdownMenuSeparator />
          <DropdownMenuGroup>
            <DropdownMenuLabel>Show</DropdownMenuLabel>
            {SECTION_FILTERS.map(({ key, label }) => <DropdownMenuCheckboxItem key={key} checked={!view.hidden.includes(key)} closeOnClick={false} onCheckedChange={(on) => updateView({ ...view, hidden: on ? view.hidden.filter((id) => id !== key) : [...view.hidden, key] })}>{label}</DropdownMenuCheckboxItem>)}
          </DropdownMenuGroup>
        </DropdownMenuContent>
      </DropdownMenu>
    </div>

    {chats.error && <div role="alert" className="mb-2 rounded-md border border-[var(--color-border)] p-2 text-xs"><p>{chats.error}</p><button type="button" className="mt-1 min-h-9 underline focus-visible:outline focus-visible:outline-2" onClick={() => void chats.reload()}>Retry loading chats</button></div>}
    {chats.listing?.warnings.map((warning) => <p key={warning} role="status" className="text-[11px] p-2 text-amber-700">{warning}</p>)}
    {!chats.ready && <div role="status" aria-label="Loading chats" className="space-y-3 p-2 motion-safe:animate-pulse">{[0, 1, 2, 3].map((n) => <div key={n} className="h-9 rounded-md bg-[var(--color-surface-hover)]" />)}</div>}
    <div className="no-scrollbar flex min-h-0 flex-1 flex-col overflow-y-auto">
      {blocks.map((block, index) => {
        const open = isOpen(block.key), flex = block.key === flexKey, target = resizeTarget(index);
        return <Fragment key={block.key}>
          <section aria-label={block.label || undefined} data-section={block.key} className="flex min-h-0 flex-col" style={!open ? { flex: "0 0 auto" } : flex ? { flex: "1 1 0px", minHeight: FLEX_MIN } : { flex: "0 1 auto", minHeight: block.count ? SECTION_MIN : undefined }}>
            <h3 className="shrink-0"><button type="button" aria-label={`${block.label} ${block.count}`} aria-expanded={open} onClick={() => toggleSection(block.key)} className="flex min-h-10 w-full items-center gap-2 rounded-md px-2 text-[11px] font-medium text-[var(--color-chat-sidebar-muted)] hover:bg-[var(--color-surface-hover)] focus-visible:outline focus-visible:outline-2">
              <ChevronRight size={12} aria-hidden="true" className={open ? "rotate-90" : ""} />
              <SourceIcon source={block.key} /><span className="min-w-0 flex-1 truncate text-left">{block.label}</span><span className="tabular-nums">{block.count}</span>
            </button></h3>
            {open && <motion.div layoutScroll ref={(node: HTMLDivElement | null) => { if (node) bodies.current.set(block.key, node); else bodies.current.delete(block.key); }} data-section-body={block.key}
              className={`no-scrollbar min-h-0 overflow-y-auto overflow-x-hidden ${flex ? "flex-1" : ""}`} style={flex ? undefined : { flex: "0 1 auto", maxHeight: heights[block.key] ?? DEFAULT_SECTION_HEIGHT }}>
              {block.key === "bots" ? byActivity(unpinnedBots, (entry) => entry.main).map(renderBot) : block.key === "pinned" ? <>{byActivity(pinnedBots, (entry) => entry.main).map(renderBot)}{(view.sortBy === "project" ? block.rows : byActivity(block.rows, (row) => row)).map(renderRow)}</> : (view.sortBy === "project" ? block.rows : byActivity(block.rows, (row) => row)).map(renderRow)}
            </motion.div>}
          </section>
          {target && <div role="separator" aria-orientation="horizontal" aria-label={`Resize ${blocks[target.sign === 1 ? index : index + 1].label}`} tabIndex={0}
            aria-valuemin={ROW} aria-valuemax={2000} aria-valuenow={Math.round(heights[target.key] ?? bodies.current.get(target.key)?.offsetHeight ?? DEFAULT_SECTION_HEIGHT)}
            onPointerDown={(event) => startDrag(event, target.key, target.sign)} onKeyDown={(event) => nudge(event, target.key, target.sign)}
            className={`${styles.sectionSeparator} shrink-0 touch-none`} />}
        </Fragment>;
      })}
      {searching && <div role="status" className="flex items-center gap-2 px-3 py-2 text-xs text-[var(--color-chat-sidebar-muted)]"><span className="h-3 w-3 animate-spin rounded-full border-2 border-current border-t-transparent" aria-hidden="true" />Searching messages...</div>}
      {chats.ready && !chats.error && !searching && !blocks.length && <div className="p-3 text-xs text-[var(--color-chat-sidebar-muted)]"><p>{query ? "No conversations match this search." : view.hidden.length ? "Every section is switched off in the filter menu." : `No conversations${chats.filter ? ` for ${chats.filter}` : ""} yet.`}</p>{query && <button type="button" className="mt-1 min-h-9 underline focus-visible:outline focus-visible:outline-2" onClick={() => setQuery("")}>Clear search</button>}</div>}
    </div>
  </div>;
}
export function HermesNewChatDialog({ chats }: { chats: HermesChatsController }) {
  const [mode, setMode] = useState<NewChatMode>("solo");
  const [bots, setBots] = useState<string[]>([]);
  const open = chats.dialog !== null;
  useEffect(() => { if (chats.dialog) { setMode(chats.dialog); setBots([]); } }, [chats.dialog]);
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") chats.closeDialog(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, chats]);
  if (!open) return null;
  const groupsOff = !chats.listing?.groupsAvailable;
  const toggle = (profile: string) => setBots((prev) => mode === "solo" ? [profile] : prev.includes(profile) ? prev.filter((p) => p !== profile) : [...prev, profile]);
  const valid = mode === "solo" ? bots.length === 1 : bots.length >= 2 && bots.length <= 6 && !groupsOff;
  return <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40" onMouseDown={(e) => { if (e.target === e.currentTarget) chats.closeDialog(); }}>
    <div role="dialog" aria-modal="true" aria-label="New chat" className="w-[360px] max-w-[92vw] rounded-xl border border-[var(--color-border)] bg-[var(--color-bg)] p-5 shadow-xl">
      <div className="mb-4 flex rounded-lg bg-[var(--color-surface-hover)] p-0.5 text-sm" role="tablist">
        {(["solo", "group"] as const).map((entry) => <button key={entry} type="button" role="tab" aria-selected={mode === entry} onClick={() => { setMode(entry); setBots((prev) => entry === "solo" ? prev.slice(0, 1) : prev); }} className={`flex-1 rounded-md py-1 ${mode === entry ? "bg-[var(--color-bg)] font-medium shadow-sm" : "text-[var(--color-text-muted)]"}`}>{entry === "solo" ? "Solo" : "Group"}</button>)}
      </div>
      <p className="mb-2 text-xs text-[var(--color-text-muted)]">{mode === "solo" ? "Pick one agent." : "Pick two to six agents."}</p>
      <div role="group" aria-label="Agents">
        {chats.listing?.profiles.map((profile) => <label key={profile} className="flex cursor-pointer items-center gap-3 rounded-lg p-2 hover:bg-[var(--color-surface-hover)]">
          <input type={mode === "solo" ? "radio" : "checkbox"} name="hermes-agent" checked={bots.includes(profile)} disabled={chats.creating} onChange={() => toggle(profile)} />
          <ProfileAvatar name={profile} className="h-7 w-7" /><span className="text-sm">{botName(profile)}</span>
        </label>)}
      </div>
      {mode === "group" && groupsOff && <p className="mt-2 text-xs text-amber-700">Group chats are not connected on this server.</p>}
      {chats.error && <p role="alert" className="mt-2 text-xs text-red-600">{chats.error}</p>}
      <div className="mt-4 flex justify-end gap-2 text-sm">
        <button type="button" onClick={chats.closeDialog} className="rounded-lg px-3 py-1.5 hover:bg-[var(--color-surface-hover)]">Cancel</button>
        <button type="button" disabled={chats.creating || !valid} onClick={() => void (mode === "solo" ? (startsFreshChat(bots[0]) ? chats.create(bots) : chats.openBot(bots[0])) : chats.create(bots))} className="rounded-lg bg-[var(--color-text)] px-3 py-1.5 text-[var(--color-bg)] disabled:opacity-40">{chats.creating ? "Creating…" : "Start chat"}</button>
      </div>
    </div>
  </div>;
}
/** Shown when nothing is selected. Selected chats, solo or group, render in the existing ChatPanel. */
export function HermesConversationPanel(_props: { chats: HermesChatsController }) {
  return <section className="flex-1 min-h-0 flex items-center justify-center text-sm text-[var(--color-text-muted)]" aria-label="Hermes chat">Select a chat, or use + to start one.</section>;
}
