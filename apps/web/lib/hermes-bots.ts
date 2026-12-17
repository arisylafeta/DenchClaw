import { canViewConversation, sourceSection, type HermesConversation } from "./hermes-conversations";

/**
 * single: one main session per bot (personal: one per user; shared: one for the team). Opening the bot continues it.
 * multi: ordinary chats; opening the bot starts a new one.
 * freshChats (single only): the Bots row opens the main session, and New chat with the bot starts a fresh private chat
 * that never becomes the main session (the main session is shared, so a private chat is out of its scope).
 */
export type BotMode = "single" | "multi";
export type BotScope = "personal" | "shared";
export type BotConfig = { mode: BotMode; scope: BotScope; name?: string; freshChats?: boolean };

const BOTS: Record<string, BotConfig> = {
  sorcerer: { mode: "single", scope: "shared", name: "Sourcing Requests", freshChats: true },
  // Both, like Enricho: shared main chat on the Bots row, fresh private chats from New chat (Ari, 2 Dec 2026).
  papajules: { mode: "single", scope: "shared", name: "Jules Watcher", freshChats: true },
  dismantlercampaigns: { mode: "single", scope: "personal", name: "Dismantler Campaigns" },
  // Shared like Enricho: one team main chat (Ari's pinned session) on the Bots row, fresh private chats from New chat (Ari, 17 Dec 2026).
  auctions: { mode: "single", scope: "shared", name: "Auctions", freshChats: true },
  support: { mode: "single", scope: "shared", name: "Support", freshChats: true },
  // Both: a shared main chat on the Bots row, and fresh private chats from New chat (Ari, 30 Nov 2026).
  enricho: { mode: "single", scope: "shared", name: "Enricho", freshChats: true },
  recyclops: { mode: "single", scope: "shared", name: "Recycling Requests", freshChats: true },
  haulie: { mode: "single", scope: "shared", name: "Haulie", freshChats: true },
  usersuccess: { mode: "single", scope: "personal", name: "User Success" },
};
const MULTI: BotConfig = { mode: "multi", scope: "personal" };

/** New chat with this bot starts a fresh chat instead of reopening its main session. */
export function startsFreshChat(profile: string): boolean {
  const config = botConfig(profile);
  return config.mode === "multi" || config.freshChats === true;
}

/** Display name for a bot; the Hermes profile id (and its sessions) stays the same. */
export function botName(profile: string): string {
  return botConfig(profile).name ?? profile;
}

export function botConfig(profile: string): BotConfig {
  return Object.hasOwn(BOTS, profile) ? BOTS[profile] : MULTI;
}

/** The canonical Bot Chat Hermes keeps per profile: source "local", titled "Bot Chat". Cron bot-chat delivery and bot-to-bot messages land here. */
export function isBotChat(row: HermesConversation): boolean {
  return row.kind === "solo" && row.source === "local" && /^Bot Chat\b/.test(row.title);
}

/**
 * The bot's main session. Every bot opens its canonical Bot Chat when it has one (newest if compression continued it).
 * Without one, a single bot falls back to its newest ordinary chat in the bot's scope. Compression continues a session under a newer id,
 * so the newest chat is also the tip of the main session's chain. Scheduled, messaging and group sessions never qualify.
 */
export function mainSession(rows: HermesConversation[], profile: string, userId: string | null | undefined): HermesConversation | null {
  const { mode, scope } = botConfig(profile);
  let botChat: HermesConversation | null = null;
  for (const row of rows) {
    if (row.profile === profile && isBotChat(row) && canViewConversation(row, userId) && (!botChat || row.updatedAt > botChat.updatedAt)) botChat = row;
  }
  if (botChat || mode !== "single") return botChat;
  let main: HermesConversation | null = null;
  for (const row of rows) {
    if (row.kind !== "solo" || row.profile !== profile || sourceSection(row).key !== "chats" || !canViewConversation(row, userId)) continue;
    const inScope = scope === "shared" ? row.access?.visibility === "team" : row.access?.visibility === "private" && !!userId && row.access.ownerId === userId;
    if (inScope && (!main || row.updatedAt > main.updatedAt)) main = row;
  }
  return main;
}

/**
 * The one title for a chat, used by the sidebar and the chat header: a single bot's main session is called by the bot's
 * name, every other chat by its own title. Without the listing (row not loaded yet) a single bot without fresh chats
 * can only be its main session.
 */
export function conversationTitle(row: HermesConversation | undefined, rows: HermesConversation[], userId: string | null | undefined, fallback: { profile?: string; title?: string }): string {
  const profile = row?.profile ?? fallback.profile;
  if (profile && row && isBotChat(row) && mainSession(rows, profile, userId)?.key === row.key) return botName(profile);
  if (profile && botConfig(profile).mode === "single") {
    if (row ? mainSession(rows, profile, userId)?.key === row.key : !botConfig(profile).freshChats) return botName(profile);
  }
  return row?.title || fallback.title || "";
}

export type BotEntry = { profile: string; config: BotConfig; main: HermesConversation | null };

/** The Bots section, alphabetical: every single-session bot, plus any multi bot that has a Bot Chat. Other multi bots are started from New chat. */
export function botEntries(profiles: string[], rows: HermesConversation[], userId: string | null | undefined): BotEntry[] {
  return [...new Set(profiles)]
    .map((profile) => ({ profile, config: botConfig(profile), main: mainSession(rows, profile, userId) }))
    .filter((entry) => entry.config.mode === "single" || entry.main)
    .sort((a, b) => botName(a.profile).localeCompare(botName(b.profile)));
}
