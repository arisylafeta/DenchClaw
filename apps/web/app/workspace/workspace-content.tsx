"use client";

import { startVisiblePoll } from "@/lib/visible-poll";
import { conversationTitle } from "@/lib/hermes-bots";
import { Suspense, useEffect, useState, useCallback, useRef, useMemo, useReducer, type ReactNode } from "react";
import { useSearchParams, useRouter } from "next/navigation";
import { WorkspaceSidebar } from "../components/workspace/workspace-sidebar";
import { FileManagerTree, type TreeNode } from "../components/workspace/file-manager-tree";
import { useWorkspaceWatcher } from "../hooks/use-workspace-watcher";
import { notifyWorkspaceObjectsChanged, useCrmNavigationTree } from "../hooks/use-crm-navigation-tree";
import { resolveWorkspaceFileReference } from "@/lib/workspace-file-reference";
import { RightPanelContent } from "../components/workspace/right-panel-content";
import type {
  ContentState,
  ObjectData,
  FileData,
} from "./content-state";
import { ObjectTable, AddEntryModal } from "../components/workspace/object-table";
import tableStyles from "../components/ui/data-table.module.css";
import { ObjectKanban } from "../components/workspace/object-kanban";
import { ObjectCalendar, type CalendarDateChangePayload } from "../components/workspace/object-calendar";
import { ObjectTimeline, type TimelineDateChangePayload } from "../components/workspace/object-timeline";
import { ObjectGallery } from "../components/workspace/object-gallery";
import { ObjectList } from "../components/workspace/object-list";
import { ViewTypeSwitcher } from "../components/workspace/view-type-switcher";
import { ViewSettingsPopover } from "../components/workspace/view-settings-popover";
import { IconPicker } from "../components/workspace/icon-picker";
import { DocumentView } from "../components/workspace/document-view";
import { FileViewer, isSpreadsheetFile } from "../components/workspace/file-viewer";
import { SpreadsheetEditor } from "../components/workspace/spreadsheet-editor";
import { HtmlViewer } from "../components/workspace/html-viewer";
import { AppViewer } from "../components/workspace/app-viewer";
import { MonacoCodeEditor } from "../components/workspace/code-editor";
import { MediaViewer, detectMediaType, type MediaType } from "../components/workspace/media-viewer";
import { DatabaseViewer, DuckDBMissing } from "../components/workspace/database-viewer";
import { RichDocumentEditor, isDocxFile, isTxtFile, textToHtml } from "../components/workspace/rich-document-editor";
import { Breadcrumbs } from "../components/workspace/breadcrumbs";
import { EmptyState } from "../components/workspace/empty-state";
import { ReportViewer } from "../components/charts/report-viewer";
import { InboxView } from "../components/crm/inbox/inbox-view";
import { CalendarView } from "../components/crm/calendar-view";
import { PersonProfile } from "../components/crm/person-profile";
import { CompanyProfile } from "../components/crm/company-profile";
import { ChatPanel, type ChatPanelHandle, type SubagentSpawnInfo } from "../components/chat-panel";
import { EntryDetailPanel } from "../components/workspace/entry-detail-panel";
import { TradesPreviewView } from "../components/bulk-trades/trades-preview-view";
import { DemandView } from "../components/demand/demand-view";
import { TradeListingTab } from "../components/bulk-trades/trade-listing-tab";
import { MailDraftView } from "../components/crm/inbox/mail-draft-view";
import { MailMessageView } from "../components/crm/inbox/mail-message-view";
import { mailDraftPath, mailMessagePath, parseMailDraftPath, parseMailMessagePath } from "@/lib/mail-artifacts";
import { BULK_TRADES_PATH, TRADES_PREVIEW_PATH, buildBulkTradesUrl, carryBulkTradesParams, isBulkTradesHref, isTradesPreviewHref, parseBulkTradesRoute, parseTradeListingPath, tradeListingPath, type BulkTradesRoute } from "@/lib/bulk-trades-url";
import { DismantlersView } from "../components/dismantlers/dismantlers-view";
import { MarketplacePulseView } from "../components/marketplace-pulse/marketplace-pulse-view";
import { LeaderboardView } from "../components/leaderboard/leaderboard-view";
import { RelayView } from "../components/relay/relay-view";
import { HomeView } from "../components/home/home-view";
import { useSearchIndex } from "@/lib/search-index";
import {
  parseWorkspaceLink,
  interceptWorkspaceLinkClick,
  parseUrlState,
  buildUrl,
  serializeUrlState,
  mergePreservedTableView,
  type WorkspaceUrlState,
} from "@/lib/workspace-links";
import {
  type WorkspaceTabsState,
  type ContentTab,
  type ContentTabKind,
  EMPTY_TABS_STATE,
  workspaceTabsReducer,
  selectActiveContentTab,
  selectActivePath,
  ensureChatPresent,
  deactivateMarkdownTab,
  isMarkdownPath,
  loadTabsState,
  mergeOpenTabs,
  saveTabsState,
  inferContentTabKindFromPath,
  inferContentTabTitle,
  contentTabIdFor,
  applyUrlToState,
  projectUrlState,
  createDraftChatTab,
  createSessionChatTab,
  createSubagentChatTab,
  createGatewayChatTab,
  makeContentTab,
} from "@/lib/workspace-tabs";
import { isCodeFile } from "@/lib/report-utils";
import { displayObjectName, displayObjectNameSingular } from "@/lib/object-display-name";
import { isSeedPeopleObjectId, isSeedCompanyObjectId } from "@/lib/seed-object-ids";
import { CronDashboard } from "../components/cron/cron-dashboard";
import { SkillStorePanel } from "../components/skill-store/skill-store-panel";
import { CloudSettingsPanel } from "../components/settings/cloud-settings-panel";
import { CronJobDetail } from "../components/cron/cron-job-detail";
import { CronSessionView } from "../components/cron/cron-session-view";
import type { TableSelectionContext } from "@/lib/table-selection";
import type { CronJob, CronJobsResponse } from "../types/cron";
import { useIsMobile } from "../hooks/use-mobile";
import { ObjectFilterBar } from "../components/workspace/object-filter-bar";
import {
  type FilterGroup, type SortRule, type SavedView, type ViewType,
  type ViewTypeSettings,
  emptyFilterGroup, serializeFilters, resolveViewType, resolveViewSettings,
  autoDetectViewField,
} from "@/lib/object-filters";
import { UnicodeSpinner } from "../components/unicode-spinner";
import { ToastProvider } from "../components/workspace/toast";
import { ChatSessionsSidebar, type SidebarGatewaySession } from "../components/workspace/chat-sessions-sidebar";
import { useHermesConversations, HermesConversationList, HermesNewChatDialog, type HermesChatsController } from "../components/workspace/hermes-conversations";
import { ChatListSkeleton } from "../components/chat-loading-skeleton";
import { GroupBadge } from "../components/workspace/group-chat";
import { automation, parseConversationKey } from "@/lib/hermes-conversations";
import { RightPanel } from "../components/workspace/right-panel";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "../components/ui/dropdown-menu";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from "../components/ui/context-menu";
import { resolveActiveViewSyncDecision } from "./object-view-active-view";
import { mergeNewlySeenColumns } from "./object-view-column-discovery";
import { resetWorkspaceStateOnSwitch } from "./workspace-switch";
import { contentUsesFullView, type WorkspacePanelLayout } from "./content-layout";
import { useContentFullView } from "./use-content-full-view";
import responsiveStyles from "./workspace-responsive.module.css";
import { useWorkspaceVisualViewport } from "./use-workspace-visual-viewport";
// Note: TabBar (the chrome-tabs strip used by the legacy single-strip layout)
// is no longer used here — the v3 layout has separate inline strips for
// chats and content. Keep the file for components that may still mount it.
import {
  createChatRunsSnapshot,
  mergeChatRuntimeSnapshot,
  removeChatRuntimeSnapshot,
  type ChatTabRuntimeSnapshot,
  type ChatRunsSnapshot,
  type ChatPanelRuntimeState,
} from "@/lib/chat-session-registry";
import {
  fileReadUrl as fileApiUrl,
  rawFileReadUrl as rawFileUrl,
  isAbsolutePath,
  isVirtualPath,
} from "@/lib/workspace-paths";
import dynamic from "next/dynamic";

const TerminalDrawer = dynamic(
  () => import("../components/terminal/terminal-drawer"),
  { ssr: false },
);

/** Only the visible panel has a current subscription; hidden panels use the server listing. */
export function WorkspaceHermesConversationList({ chats, snapshots, visibleTabId, onOpen, onDelete }: {
  chats: HermesChatsController;
  snapshots: Record<string, ChatTabRuntimeSnapshot>;
  visibleTabId: string | null;
  /** Called when a chat is clicked, so a hidden chat pane is shown again. */
  onOpen?: () => void;
  onDelete?: (sessionId: string) => void | Promise<void>;
}) {
  const visible = Object.values(snapshots).filter(snapshot => snapshot.tabId === visibleTabId && snapshot.sessionId);
  return <HermesConversationList chats={chats} onOpen={onOpen} onDelete={onDelete}
    workingKeys={new Set(visible.filter(snapshot => snapshot.isStreaming && !snapshot.background).map(snapshot => snapshot.sessionId!))}
    backgroundKeys={new Set(visible.filter(snapshot => snapshot.background).map(snapshot => snapshot.sessionId!))}
    awaitingKeys={new Set(visible.filter(snapshot => snapshot.awaiting).map(snapshot => snapshot.sessionId!))} />;
}

// --- Types ---

type WorkspaceContext = {
  exists: boolean;
  organization?: { id?: string; name?: string; slug?: string };
  members?: Array<{ id: string; name: string; email: string; role: string }>;
};

// `ContentState`, `ObjectData`, `FileData`, and `DenchAppManifest` live in
// `./content-state` so they can be shared with `useTabContent` and
// `RightPanelContent` without pulling in the whole god-component.
export type { DenchAppManifest } from "./content-state";

type WebSession = {
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  messageCount: number;
  filePath?: string;
};

type SkillTemplateConsumeResponse = {
  prompt: string | null;
  templateId?: string;
};

// Left sidebar has two visual modes driven by width:
// - compact (icon-only) at LEFT_SIDEBAR_COMPACT_WIDTH
// - full (labels, chat list, CRM nav) at >= LEFT_SIDEBAR_FULL_MIN
// Dragging the resize handle below LEFT_SIDEBAR_COMPACT_THRESHOLD snaps to compact;
// dragging into the [threshold, full min) gap snaps to full min.
const LEFT_SIDEBAR_COMPACT_WIDTH = 56;
const LEFT_SIDEBAR_COMPACT_THRESHOLD = 140;
const LEFT_SIDEBAR_FULL_MIN = 200;
const LEFT_SIDEBAR_FULL_DEFAULT = 260;
const LEFT_SIDEBAR_MIN = LEFT_SIDEBAR_COMPACT_WIDTH;
const LEFT_SIDEBAR_MAX = 480;
const CENTER_PANEL_MIN = 480;
/** The chat can be dragged down to a slim rail (about 5% of a desktop screen) beside a wide page, and dragged back. */
const CHAT_RAIL_WIDTH = 72;
/** Below this width the chat shows as the rail instead of a squashed transcript. */
const CHAT_RAIL_THRESHOLD = 260;
/** Mail drafts read like a letter: open them at a compact width, not full-bleed. */
const MAIL_DRAFT_PANEL_WIDTH = 600;
const RIGHT_PANEL_MIN = 360;
const RIGHT_PANEL_MAX = 2000;
const STORAGE_LEFT = "dench-workspace-left-sidebar-width";
const STORAGE_RIGHT_PANEL = "dench-workspace-right-panel-width";
const STORAGE_RIGHT_PANEL_COLLAPSED = "dench-workspace-right-panel-collapsed";
const STORAGE_CHAT_PANEL_COLLAPSED = "dench-workspace-chat-panel-collapsed";
const STORAGE_FILE_TREE_COLLAPSED = "dench-workspace-file-tree-collapsed";

function isDesktopWorkspaceViewport(): boolean {
  return typeof window !== "undefined" && window.matchMedia("(min-width: 768px)").matches;
}
const FILE_TREE_WIDTH = 240;

function clamp(n: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, n));
}

/** Vertical resize handle; uses cursor position so the handle follows the mouse (no stuck-at-limit). */
function ResizeHandle({
  mode,
  containerRef,
  min,
  max,
  onResize,
}: {
  mode: "left" | "right";
  containerRef: React.RefObject<HTMLElement | null>;
  min: number;
  max: number;
  onResize: (width: number) => void;
}) {
  const [isDragging, setIsDragging] = useState(false);
  const onMouseDown = useCallback(
    (e: React.MouseEvent) => {
      e.preventDefault();
      setIsDragging(true);
      const move = (ev: MouseEvent) => {
        const el = containerRef.current;
        if (!el) {return;}
        const rect = el.getBoundingClientRect();
        const width =
          mode === "left"
            ? ev.clientX - rect.left
            : rect.right - ev.clientX;
        onResize(clamp(width, min, max));
      };
      const up = () => {
        setIsDragging(false);
        document.removeEventListener("mousemove", move);
        document.removeEventListener("mouseup", up);
        document.body.style.removeProperty("user-select");
        document.body.style.removeProperty("cursor");
        document.body.classList.remove("resizing");
      };
      document.body.style.setProperty("user-select", "none");
      document.body.style.setProperty("cursor", "col-resize");
      document.body.classList.add("resizing");
      document.addEventListener("mousemove", move);
      document.addEventListener("mouseup", up);
    },
    [containerRef, mode, min, max, onResize],
  );
  const showHover = isDragging || undefined;
  return (
    <div
      role="separator"
      aria-orientation="vertical"
      onMouseDown={onMouseDown}
      className={`cursor-col-resize flex justify-center transition-colors ${showHover ? "bg-blue-600/30" : "hover:bg-blue-600/30"}`}
      style={{ position: "absolute", [mode === "left" ? "right" : "left"]: -2, top: 0, bottom: 0, width: 4, zIndex: 40 }}
    />
  );
}

// `TabIcon` and `ensureChatTabPresent` moved into
// `apps/web/app/components/workspace/content-tab-icon.tsx` and
// `apps/web/lib/workspace-tabs.ts` respectively, so the new model owns its
// own UI helpers and invariants.

/** Find a node in the tree by exact path. */
function findNode(
  tree: TreeNode[],
  path: string,
): TreeNode | null {
  for (const node of tree) {
    if (node.path === path) {return node;}
    if (node.children) {
      const found = findNode(node.children, path);
      if (found) {return found;}
    }
  }
  return null;
}

/** Extract the object name from a tree path (last segment). */
function objectNameFromPath(path: string): string {
  const segments = path.split("/");
  return segments[segments.length - 1];
}

/**
 * Locate a workspace object node by its raw object name (e.g. `"people"`,
 * `"company"`, `"vc_lead"`). Walks the raw tree so CRM navigation can find
 * objects independently from how the file tree chooses to render them.
 * Returns `null` if no matching node exists.
 */
function findCrmObjectNode(nodes: TreeNode[], objectName: string): TreeNode | null {
  for (const node of nodes) {
    if (node.type === "object" && objectNameFromPath(node.path) === objectName) {
      return node;
    }
    if (node.children) {
      const found = findCrmObjectNode(node.children, objectName);
      if (found) {return found;}
    }
  }
  return null;
}

/**
 * Resolve a dedicated CRM workspace object node, falling back to a
 * synthetic `{ name, path, type: "object" }` node when the tree fetch hasn't
 * surfaced it yet (or when the user is hitting the URL before the workspace
 * is fully populated). The synthetic path matches the seed schema's raw
 * object name so `loadContent` resolves it via `/api/workspace/objects/<name>`.
 */
function resolveCrmObjectNode(tree: TreeNode[], objectName: "people" | "company" | "campaign"): TreeNode {
  return (
    findCrmObjectNode(tree, objectName) ?? {
      name: objectName,
      path: objectName,
      type: "object",
    }
  );
}

/**
 * Walk the workspace tree and collect every object node that should appear in
 * the sidebar's CRM section. Excludes objects with dedicated rows in the
 * hard-coded CRM nav. Hidden CRM-only
 * objects (`email_thread` / `email_message` / `calendar_event` / `interaction`)
 * are filtered out upstream by the tree API and never appear here.
 */
const CRM_NAV_EXCLUDED_OBJECT_NAMES: ReadonlySet<string> = new Set([
  "people",
  "company",
  "companies",
  "campaign",
]);

/**
 * Object names whose reverse-relation columns are considered noise on the
 * People and Companies tables. These are system-managed CRM tables
 * (`email_thread`, `email_message`, `calendar_event`, `interaction`) that
 * the Gmail/Calendar sync auto-populates; their reverse chips on a People
 * or Company row aren't actionable for the user, so we default-hide them.
 *
 * Custom CRM objects' reverse columns are unaffected — only People and
 * Companies have the hiding applied. Surfacing these as opt-in toggles in
 * the column picker is future work.
 */
const NOISY_CRM_REVERSE_SOURCES: ReadonlySet<string> = new Set([
  "email_thread",
  "email_message",
  "calendar_event",
  "interaction",
]);

/** Object names that get noisy reverse columns hidden by default. */
const HIDE_NOISY_REVERSE_FOR_OBJECT_NAMES: ReadonlySet<string> = new Set([
  "people",
  "company",
  "companies",
]);

function collectCrmObjectNodes(
  tree: TreeNode[],
): Array<{ name: string; icon?: string; defaultView?: "table" | "kanban" }> {
  const byName = new Map<string, { name: string; icon?: string; defaultView?: "table" | "kanban" }>();
  function walk(nodes: TreeNode[]) {
    for (const node of nodes) {
      if (node.type === "object") {
        const name = objectNameFromPath(node.path);
        if (!CRM_NAV_EXCLUDED_OBJECT_NAMES.has(name) && !byName.has(name)) {
          byName.set(name, { name, icon: node.icon, defaultView: node.defaultView });
        }
      }
      if (node.children) {walk(node.children);}
    }
  }
  walk(tree);
  const priority = new Map([
    ["work_task", 0],
    ["automation_loop", 1],
    ["automation_loop_run", 2],
  ]);
  return [...byName.values()].toSorted((a, b) => {
    const rankDifference = (priority.get(a.name) ?? 100) - (priority.get(b.name) ?? 100);
    return rankDifference || a.name.localeCompare(b.name);
  });
}

/**
 * Map a TreeNode-style type + path to the new content-tab kind. Virtual
 * paths (`~cron`, `~skills`, etc.) take precedence over the literal node
 * type so a synthetic `{path:"~cron", type:"folder"}` opens as the cron
 * dashboard, not as a directory listing.
 */
export function nodeToContentTabKind(nodeType: string, path: string): ContentTabKind {
  if (path === "campaign") {return "campaigns";}
  if (path === "~cron") return "cron-dashboard";
  if (path.startsWith("~cron/")) return "cron-job";
  if (path === "~skills") return "skills";
  if (path === "~cloud") return "cloud";
  if (path.startsWith("~platform-admin/")) return "platform-admin";
  if (path === "~crm/inbox") return "crm-inbox";
  if (path === "~crm/home") return "crm-home";
  if (path === "~crm/leaderboard") return "crm-leaderboard";
  if (path === "~crm/relay") return "crm-relay";
  if (path === "~crm/calendar") return "crm-calendar";
  if (path === "~crm/demand") return "crm-demand";
  if (path === TRADES_PREVIEW_PATH) return "trades-preview";
  if (parseTradeListingPath(path)) return "trade-listing";
  if (parseMailDraftPath(path)) return "mail-draft";
  if (parseMailMessagePath(path)) return "mail-message";
  switch (nodeType) {
    case "object": return "object";
    case "document": return "document";
    case "database": return "database";
    case "report": return "report";
    case "app": return "app";
    case "folder": return "directory";
    case "file":
    default: return "file";
  }
}

/** Normalize chat path references (supports file:// URLs). */
function normalizeChatPath(path: string): string {
  const trimmed = path.trim();
  if (!trimmed.startsWith("file://")) {
    return trimmed;
  }
  try {
    const url = new URL(trimmed);
    if (url.protocol !== "file:") {
      return trimmed;
    }
    const decoded = decodeURIComponent(url.pathname);
    // Windows file URLs are /C:/... in URL form
    if (/^\/[A-Za-z]:\//.test(decoded)) {
      return decoded.slice(1);
    }
    return decoded;
  } catch {
    return trimmed;
  }
}

/**
 * Resolve a path with fallback strategies:
 * 1. Exact match
 * 2. Try with knowledge/ prefix
 * 3. Try stripping knowledge/ prefix
 * 4. Match last segment against object names
 */
function resolveNode(
  tree: TreeNode[],
  path: string,
): TreeNode | null {
  let node = findNode(tree, path);
  if (node) {return node;}

  if (!path.startsWith("knowledge/")) {
    node = findNode(tree, `knowledge/${path}`);
    if (node) {return node;}
  }

  if (path.startsWith("knowledge/")) {
    node = findNode(tree, path.slice("knowledge/".length));
    if (node) {return node;}
  }

  const lastSegment = path.split("/").pop();
  if (lastSegment) {
    function findByName(nodes: TreeNode[]): TreeNode | null {
      for (const n of nodes) {
        if (n.type === "object" && objectNameFromPath(n.path) === lastSegment) {return n;}
        if (n.children) {
          const found = findByName(n.children);
          if (found) {return found;}
        }
      }
      return null;
    }
    node = findByName(tree);
    if (node) {return node;}
  }

  return null;
}

// --- Main Page ---

export function WorkspaceShell() {
  return (
    <ToastProvider>
      <Suspense fallback={
        <div className="flex h-screen items-center justify-center" style={{ background: "var(--color-bg)" }}>
          <UnicodeSpinner name="braille" className="text-2xl" style={{ color: "var(--color-text-muted)" }} />
        </div>
      }>
        <WorkspaceAccountBoundary />
      </Suspense>
    </ToastProvider>
  );
}

/**
 * Chats, tabs and in-flight responses belong to one signed-in account. A different verified account remounts the page, which
 * drops every mounted chat and its late responses. Verifying the first account keeps the page, so early typing survives.
 */
function WorkspaceAccountBoundary() {
  const hermesChats = useHermesConversations();
  const [session, setSession] = useState<{ account: string | null; epoch: number }>({ account: null, epoch: 0 });
  const verified = hermesChats.accountId;
  if (verified !== undefined && verified !== session.account) {
    setSession({ account: verified, epoch: session.account === null ? session.epoch : session.epoch + 1 });
  }
  return <WorkspacePageInner key={session.epoch} hermesChats={hermesChats} />;
}

function WorkspacePageInner({ hermesChats }: { hermesChats: HermesChatsController }) {
  const searchParams = useSearchParams();
  const router = useRouter();
  // `hydrationPhase` gates the URL sync effect so it doesn't push a URL
  // before the URL→state hydration has run. `postHydrationRender` is set by
  // the hydration effect and skipped once by the URL sync effect so that
  // re-applying the same URL doesn't trigger a redundant push.
  const hydrationPhase = useRef<"init" | "hydrated">("init");
  const postHydrationRender = useRef(false);

  // Visible main chat panel ref for session management
  const chatRef = useRef<ChatPanelHandle>(null);
  // Mounted main chat panels keyed by tab id so inactive tabs can keep streaming.
  const chatPanelRefs = useRef<Record<string, ChatPanelHandle | null>>({});
  const skillTemplateHandoffCheckedRef = useRef(false);
  const skillTemplatePromptSentRef = useRef(false);
  // Root layout ref for resize handle position (handle follows cursor)
  const layoutRef = useRef<HTMLDivElement>(null);
  useWorkspaceVisualViewport(layoutRef);
  const [layoutWidth, setLayoutWidth] = useState(0);

  // Live-reactive tree via SSE watcher (with browse-mode support)
  const {
    tree, loading: treeLoading, exists: workspaceExists, refresh: refreshTree,
    reconnect: reconnectWorkspaceWatcher,
    browseDir, setBrowseDir, parentDir: browseParentDir, workspaceRoot, openclawDir,
    activeWorkspace: workspaceName,
    showHidden, setShowHidden, subscribeChanges,
  } = useWorkspaceWatcher();
  const { tree: crmNavigationTree, loading: crmNavigationLoading, refresh: refreshCrmNavigation } = useCrmNavigationTree(workspaceName, subscribeChanges);

  // The multi-megabyte search index loads only when search is first used.
  // Filesystem events must not refetch it on every workspace-tree change.
  const { search: searchIndex } = useSearchIndex();

  const [context, setContext] = useState<WorkspaceContext | null>(null);

  // Chat session state
  // undefined while the account is being verified; null when it could not be.
  const accountId = hermesChats.accountId;
  // `?chat=KEY` with nothing else is a deep link. Until that chat is open the centre pane shows a
  // skeleton, not the draft tab's home screen or the "select a chat" placeholder.
  const [deepLinkPending, setDeepLinkPending] = useState(() => {
    const url = parseUrlState(searchParams);
    return !!url.chat && !url.path && !url.crm && !url.entry && !url.subagent;
  });
  const [hydrated, setHydrated] = useState(false);
  useEffect(() => {
    if (!deepLinkPending) return;
    const opened = hermesChats.enabled ? !!hermesChats.selected : hermesChats.ready && hydrated;
    if (opened) setDeepLinkPending(false);
  }, [deepLinkPending, hermesChats.enabled, hermesChats.ready, hermesChats.selected, hydrated]);
  const chatPaneLoading = !hermesChats.ready || (deepLinkPending && !hermesChats.selected);
  const [activeSessionId, setActiveSessionId] = useState<string | null>(null);
  const [sessions, setSessions] = useState<WebSession[]>([]);
  const [sessionsLoading, setSessionsLoading] = useState(true);
  const [sidebarRefreshKey, setSidebarRefreshKey] = useState(0);
  const [streamingSessionIds, setStreamingSessionIds] = useState<Set<string>>(new Set());
  const [chatRuntimeSnapshots, setChatRuntimeSnapshots] = useState<Record<string, ChatTabRuntimeSnapshot>>({});
  const [chatRunsSnapshot, setChatRunsSnapshot] = useState<ChatRunsSnapshot>(() =>
    createChatRunsSnapshot({ parentRuns: [], subagents: [] }),
  );

  // Subagent tracking
  const [subagents, setSubagents] = useState<SubagentSpawnInfo[]>([]);
  const [activeSubagentKey, setActiveSubagentKey] = useState<string | null>(null);

  // Gateway channel sessions
  const [gatewaySessions, setGatewaySessions] = useState<SidebarGatewaySession[]>([]);
  const [activeGatewaySessionKey, setActiveGatewaySessionKey] = useState<string | null>(null);

  // Cron jobs state
  const [cronJobs, setCronJobs] = useState<CronJob[]>([]);

  // Cron URL-backed view state
  const [cronView, setCronView] = useState<import("@/lib/workspace-links").CronDashboardView>("overview");
  const [cronCalMode, setCronCalMode] = useState<import("@/lib/object-filters").CalendarMode>("month");
  const [cronDate, setCronDate] = useState<string | null>(null);
  const [cronRunFilter, setCronRunFilter] = useState<import("@/lib/workspace-links").CronRunStatusFilter>("all");
  const [cronRun, setCronRun] = useState<number | null>(null);

  // Entry detail modal state
  const [entryModal, setEntryModal] = useState<{
    objectName: string;
    entryId: string;
  } | null>(null);

  // Reuse the mobile hook for both tiers; only desktop keeps side-by-side panes.
  const isMobile = useIsMobile();
  const isNarrow = useIsMobile(1024);
  const [narrowPane, setNarrowPane] = useState<"chat" | "sidebar" | "content">("chat");
  const sidebarOpen = narrowPane === "sidebar";
  const narrowContentOpen = narrowPane === "content";
  const showContent = useCallback(() => {
    if (!window.matchMedia("(min-width: 1024px)").matches) {setNarrowPane("content");}
  }, []);
  const showChat = useCallback(() => {
    setNarrowPane("chat");
    setChatPanelCollapsed(false);
  }, []);
  // Desktop preferences stay independent of the temporary narrow-screen pane.
  const [leftSidebarCollapsed, setLeftSidebarCollapsed] = useState(false);
  const [chatPanelCollapsed, setChatPanelCollapsed] = useState(false);
  const [rightPanelCollapsed, setRightPanelCollapsed] = useState(true);
  // File tree (right panel's left column) is now always available, independently
  // togglable from the right-panel collapse so users can hide it on CRM/page tabs
  // when they want more horizontal space. Persisted in localStorage.
  const [fileTreeCollapsed, setFileTreeCollapsed] = useState(false);

  // Terminal drawer state
  const [terminalOpen, setTerminalOpen] = useState(false);
  const [tableSelectionContext, setTableSelectionContext] = useState<TableSelectionContext | null>(null);

  useEffect(() => {
    const updateLayoutWidth = () => {
      setLayoutWidth(layoutRef.current?.clientWidth ?? window.innerWidth);
    };
    updateLayoutWidth();

    const observer =
      typeof ResizeObserver !== "undefined" && layoutRef.current
        ? new ResizeObserver(updateLayoutWidth)
        : null;
    if (layoutRef.current) {
      observer?.observe(layoutRef.current);
    }
    window.addEventListener("resize", updateLayoutWidth);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", updateLayoutWidth);
    };
  }, []);

  // Tabs state — single source of truth for content + chat tabs.
  // Replaces the older tabState/activePath/content/activeContentTabId quartet
  // which raced each other across effects. See `apps/web/lib/workspace-tabs.ts`.
  const [tabsState, dispatch] = useReducer(workspaceTabsReducer, EMPTY_TABS_STATE, (empty) => {
    const url = parseUrlState(searchParams);
    if (!url.chat) return ensureChatPresent(empty);
    const tab = url.subagent
      ? createSubagentChatTab({ sessionKey: url.subagent, parentSessionId: url.chat, title: "Subagent" })
      : createSessionChatTab({ sessionId: url.chat });
    return workspaceTabsReducer(empty, { type: "openChat", tab });
  });
  const bootstrapChatId = useRef(tabsState.activeChatId);
  const dirtyChatDrafts = useRef(new Set<string>());
  const tabsStateRef = useRef<WorkspaceTabsState>(EMPTY_TABS_STATE);
  useEffect(() => {
    tabsStateRef.current = tabsState;
  }, [tabsState]);

  // Tabs belong to one account and workspace: they restore once the account is known and are never read or written without it.
  // The scope records what `tabsState` was last restored for, so hydration waits for it and a late account merges instead of replacing.
  const tabScope = useRef<{ account: string | null; workspace: string | null }>({ account: null, workspace: null });
  const firstTabRestore = useRef(true);

  useEffect(() => {
    if (accountId === undefined) { return; }
    const workspace = workspaceName || null;
    const previous = tabScope.current;
    if (previous.account === accountId && previous.workspace === workspace) { return; }
    tabScope.current = { account: accountId, workspace };
    if (workspace === null) { return; }
    const loaded = loadTabsState(workspace, accountId);
    // v3 invariant: at least one chat tab must exist so the center never goes
    // blank — even when localStorage only stored file/CRM tabs.
    // Keep the first editable scaffold mounted while workspace/backend identity loads.
    const scaffold = firstTabRestore.current ? tabsStateRef.current.chatTabs.find((tab) => tab.id === bootstrapChatId.current) : undefined;
    const accountVerifiedLate = !firstTabRestore.current && previous.account === null && previous.workspace === workspace;
    firstTabRestore.current = false;
    const restored = scaffold && !loaded.chatTabs.some((tab) => tab.id === scaffold.id)
      ? { ...loaded, chatTabs: [...loaded.chatTabs, scaffold], activeChatId: parseUrlState(searchParams).chat || dirtyChatDrafts.current.has(scaffold.id) ? scaffold.id : loaded.activeChatId ?? scaffold.id }
      : accountVerifiedLate ? mergeOpenTabs(loaded, tabsStateRef.current) : loaded;
    // A reload opens on the chat, never on a restored markdown document.
    dispatch({ type: "replace", state: ensureChatPresent(deactivateMarkdownTab(restored)) });
    setChatRuntimeSnapshots({});
  }, [accountId, workspaceName]);

  // Persist tabs to localStorage on change (only after hydration completes)
  useEffect(() => {
    if (hydrationPhase.current !== "hydrated") return;
    saveTabsState(tabsState, workspaceName || null, accountId ?? null);
  }, [tabsState, workspaceName, accountId]);

  useEffect(() => {
    const validTabIds = new Set([
      ...tabsState.contentTabs.map((t) => t.id),
      ...tabsState.chatTabs.map((t) => t.id),
    ]);
    setChatRuntimeSnapshots((prev) => {
      let next = prev;
      for (const tabId of Object.keys(prev)) {
        if (!validTabIds.has(tabId)) {
          next = removeChatRuntimeSnapshot(next, tabId);
        }
      }
      return next;
    });
    for (const tabId of Object.keys(chatPanelRefs.current)) {
      if (!validTabIds.has(tabId)) {
        delete chatPanelRefs.current[tabId];
      }
    }
  }, [tabsState.contentTabs, tabsState.chatTabs]);

  // Derived selectors — `activePath` and the active tab references derive
  // from the reducer state, so they cannot drift from the tab strip.
  const activeContentTab = useMemo(
    () => selectActiveContentTab(tabsState),
    [tabsState],
  );
  const activePath = activeContentTab?.path ?? null;
  const activeContentTabId = tabsState.activeContentId;
  const activeChatTabId = tabsState.activeChatId;
  const contentTabs = tabsState.contentTabs;
  const mainChatTabs = tabsState.chatTabs;
  useEffect(() => {
    if (entryModal) {showContent();}
  }, [entryModal, showContent]);
  useEffect(() => {
    if (!isMobile) {setNarrowPane((pane) => pane === "sidebar" ? "chat" : pane);}
  }, [isMobile]);
  const chatHidden = isNarrow ? narrowContentOpen || (isMobile && sidebarOpen) : chatPanelCollapsed;
  const previousPane = useRef(narrowPane);
  const paneOpener = useRef<HTMLElement | null>(null);
  useEffect(() => {
    if (!isNarrow) {return;}
    if (narrowPane !== "chat") {
      if (previousPane.current === "chat") {paneOpener.current = document.activeElement as HTMLElement;}
      document.querySelector<HTMLButtonElement>(narrowPane === "content" ? '[aria-label="Back to chat"]' : '[aria-label="Close sidebar"]')?.focus();
    } else if (previousPane.current !== "chat") {
      paneOpener.current?.focus();
    }
    previousPane.current = narrowPane;
    const onEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape" && narrowPane !== "chat") {
        event.preventDefault();
        setNarrowPane("chat");
      }
    };
    document.addEventListener("keydown", onEscape);
    return () => document.removeEventListener("keydown", onEscape);
  }, [isNarrow, narrowPane]);
  const fullViewActive = !isNarrow && contentUsesFullView(activePath);
  const applyPanelLayout = useCallback((layout: WorkspacePanelLayout) => {
    setChatPanelCollapsed(layout.chatPanelCollapsed);
    setFileTreeCollapsed(layout.fileTreeCollapsed);
    setRightPanelCollapsed(layout.rightPanelCollapsed);
  }, []);
  const suspendPanelLayoutPersistence = useContentFullView({
    active: fullViewActive,
    layout: { chatPanelCollapsed, fileTreeCollapsed, rightPanelCollapsed },
    applyLayout: applyPanelLayout,
  });

  // Ref for the keyboard shortcut to close the active tab.
  const tabCloseActiveRef = useRef<(() => void) | null>(null);

  // v3: chat-switching helpers — dispatched against the chat-tab portion of
  // `tabsState`. They never touch the content tabs, so the right panel's
  // state is independent of which chat is shown in the center.
  const openBlankChatTab = useCallback(() => {
    const tab = createDraftChatTab();
    if (hermesChats.enabled) { hermesChats.newChat(); return tab; }
    setActiveSessionId(null);
    setActiveSubagentKey(null);
    dispatch({ type: "openChat", tab: { ...tab, preview: true } });
    return tab;
  }, [hermesChats.enabled, hermesChats.newChat]);

  const openPermanentBlankChatTab = useCallback(() => {
    const tab = createDraftChatTab();
    if (hermesChats.enabled) { hermesChats.newChat(); return tab; }
    setActiveSessionId(null);
    setActiveSubagentKey(null);
    dispatch({ type: "openChat", tab: { ...tab, preview: false } });
    return tab;
  }, [hermesChats.enabled, hermesChats.newChat]);

  const openSessionChatTab = useCallback((sessionId: string, title?: string) => {
    setActiveSessionId(sessionId);
    setActiveSubagentKey(null);
    const tab = createSessionChatTab({ sessionId, title });
    dispatch({ type: "openChat", tab: { ...tab, preview: true } });
  }, []);

  useEffect(() => {
    if (!hermesChats.selected) return;
    const draft = tabsStateRef.current.chatTabs.find(tab => tab.id === tabsStateRef.current.activeChatId && !tab.sessionId && tab.variant === "draft");
    if (draft && hermesChats.lastCreatedKey === hermesChats.selected.key) {
      // Agent selection for an already-typed draft binds its identity in place.
      dispatch({ type: "bindChatSession", tabId: draft.id, sessionId: hermesChats.selected.key });
      dispatch({ type: "renameChat", id: draft.id, title: hermesChats.selected.title });
      setActiveSessionId(hermesChats.selected.key);
      setActiveSubagentKey(null);
    } else openSessionChatTab(hermesChats.selected.key, hermesChats.selected.title);
  }, [hermesChats.selected, openSessionChatTab]);

  const lastHermesTab = useRef<string | null>(null);
  useEffect(() => {
    if (!hermesChats.enabled || lastHermesTab.current === activeChatTabId) return;
    lastHermesTab.current = activeChatTabId;
    const tab = tabsState.chatTabs.find((entry) => entry.id === activeChatTabId);
    const row = hermesChats.listing?.sessions.find((entry) => entry.key === tab?.sessionId);
    if (row && row.key !== hermesChats.selected?.key) hermesChats.select(row);
    else if (!row && tab?.sessionId && hermesChats.selected?.key !== tab.sessionId) {
      // Not in the listing (deep link or older chat): load it directly instead of leaving the pane empty.
      void hermesChats.selectKey(tab.sessionId).then((opened) => { if (!opened) setDeepLinkPending(false); });
    } else if (!tab?.sessionId && hermesChats.selected) hermesChats.clear();
  }, [activeChatTabId, tabsState.chatTabs, hermesChats]);

  const openSubagentChatTab = useCallback((params: {
    sessionKey: string;
    parentSessionId: string;
    title?: string;
  }) => {
    setActiveSessionId(params.parentSessionId);
    setActiveSubagentKey(params.sessionKey);
    const tab = createSubagentChatTab(params);
    dispatch({ type: "openChat", tab: { ...tab, preview: true } });
  }, []);

  const openGatewayChatTab = useCallback((sessionKey: string, sessionId: string, channel?: string, title?: string) => {
    setActiveSessionId(null);
    setActiveSubagentKey(null);
    setActiveGatewaySessionKey(sessionKey);
    const tab = createGatewayChatTab({
      sessionKey,
      sessionId,
      channel: channel ?? "unknown",
      title: title ?? "Channel Chat",
    });
    dispatch({ type: "openChat", tab: { ...tab, preview: true } });
  }, []);

  const promoteTabById = useCallback((tabId: string | null | undefined) => {
    if (!tabId) return;
    // Try content first, then chat — ids are unique across both.
    if (tabsStateRef.current.contentTabs.some((t) => t.id === tabId)) {
      dispatch({ type: "promoteContent", id: tabId });
    } else {
      dispatch({ type: "promoteChat", id: tabId });
    }
  }, []);

  const promoteTabByPath = useCallback((path: string | null | undefined) => {
    if (!path) return;
    dispatch({ type: "promoteContentByPath", path });
  }, []);

  // The center column always shows whichever chat tab the chat strip last
  // focused; the file panel never changes this. Derived directly from the
  // reducer state with chat-session bookkeeping as a fallback.
  const visibleMainChatTabId = useMemo(() => {
    if (activeChatTabId && mainChatTabs.some((t) => t.id === activeChatTabId)) {
      return activeChatTabId;
    }
    if (activeGatewaySessionKey) {
      const match = mainChatTabs.find((t) => t.variant === "gateway" && t.sessionKey === activeGatewaySessionKey);
      if (match) return match.id;
    }
    if (activeSubagentKey) {
      const match = mainChatTabs.find((t) => t.sessionKey === activeSubagentKey);
      if (match) return match.id;
    }
    if (activeSessionId) {
      const match = mainChatTabs.find((t) => t.sessionId === activeSessionId);
      if (match) return match.id;
    }
    return mainChatTabs[0]?.id ?? null;
  }, [activeChatTabId, activeSessionId, activeSubagentKey, activeGatewaySessionKey, mainChatTabs]);

  // Keep `activeSessionId`/`activeSubagentKey` in sync with the visible chat
  // tab so child components (composer, inbox actions) don't need to know
  // about the tabsState shape.
  useEffect(() => {
    if (!activeChatTabId) return;
    const tab = mainChatTabs.find((t) => t.id === activeChatTabId);
    if (!tab) return;
    setActiveSessionId((prev) => prev === (tab.sessionId ?? null) ? prev : tab.sessionId ?? null);
    if (tab.variant === "subagent") {
      setActiveSubagentKey((prev) => prev === (tab.sessionKey ?? null) ? prev : tab.sessionKey ?? null);
    } else {
      setActiveSubagentKey((prev) => prev === null ? prev : null);
    }
    if (tab.variant === "gateway") {
      setActiveGatewaySessionKey((prev) => prev === (tab.sessionKey ?? null) ? prev : tab.sessionKey ?? null);
    } else {
      setActiveGatewaySessionKey((prev) => prev === null ? prev : null);
    }
  }, [activeChatTabId, mainChatTabs]);

  const setMainChatPanelRef = useCallback((tabId: string, handle: ChatPanelHandle | null) => {
    chatPanelRefs.current[tabId] = handle;
  }, []);

  useEffect(() => {
    chatRef.current = visibleMainChatTabId ? chatPanelRefs.current[visibleMainChatTabId] ?? null : null;
  }, [visibleMainChatTabId]);

  const handleChatRuntimeStateChange = useCallback((tabId: string, runtime: ChatPanelRuntimeState) => {
    setChatRuntimeSnapshots((prev) =>
      mergeChatRuntimeSnapshot(prev, {
        tabId,
        ...runtime,
      }),
    );
  }, []);

  const handleChatTabSessionChange = useCallback((tabId: string, sessionId: string | null) => {
    dispatch({ type: "bindChatSession", tabId, sessionId });
    if (visibleMainChatTabId === tabId || activeChatTabId === tabId) {
      setActiveSessionId(sessionId);
      setActiveSubagentKey(null);
    }
  }, [visibleMainChatTabId, activeChatTabId]);

  const sendMessageInChatTab = useCallback((tabId: string, message: string) => {
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        void chatPanelRefs.current[tabId]?.sendNewMessage(message);
      });
    });
  }, []);

  // Navigate to a subagent panel when its card is clicked in the chat.
  // The identifier may be a childSessionKey (preferred) or a task label (legacy fallback).
  const handleSubagentClickFromChat = useCallback((identifier: string) => {
    const byKey = subagents.find((sa) => sa.childSessionKey === identifier);
    if (byKey) {
      openSubagentChatTab({
        sessionKey: byKey.childSessionKey,
        parentSessionId: byKey.parentSessionId,
        title: byKey.label || byKey.task,
      });
      return;
    }
    const byTask = subagents.find((sa) => sa.task === identifier);
    if (byTask) {
      openSubagentChatTab({
        sessionKey: byTask.childSessionKey,
        parentSessionId: byTask.parentSessionId,
        title: byTask.label || byTask.task,
      });
    }
  }, [openSubagentChatTab, subagents]);

  const handleSelectSubagent = useCallback((sessionKey: string) => {
    const subagent = subagents.find((entry) => entry.childSessionKey === sessionKey);
    if (!subagent) {
      return;
    }
    openSubagentChatTab({
      sessionKey,
      parentSessionId: subagent.parentSessionId,
      title: subagent.label || subagent.task,
    });
  }, [openSubagentChatTab, subagents]);

  const handleBackFromSubagent = useCallback(() => {
    if (!activeSubagentKey) {
      return;
    }
    const activeChild = subagents.find((entry) => entry.childSessionKey === activeSubagentKey);
    if (activeChild) {
      openSessionChatTab(activeChild.parentSessionId);
      return;
    }
    setActiveSubagentKey(null);
  }, [activeSubagentKey, openSessionChatTab, subagents]);

  /**
   * Open or focus a content tab for a TreeNode (or a synthetic node like
   * `~cron`). Stable id = `node.path` so reopening the same path focuses the
   * existing tab; preview replacement happens atomically in the reducer.
   */
  const openTabForNode = useCallback((
    node: { path: string; name: string; type: string },
    options?: { preview?: boolean },
  ) => {
    showContent();
    const kind = nodeToContentTabKind(node.type, node.path);
    const isObject = kind === "object";
    const title = isObject
      ? displayObjectName(node.name)
      : inferContentTabTitle(node.path, node.name);
    dispatch({
      type: "openContent",
      tab: {
        id: contentTabIdFor(kind, node.path),
        kind,
        path: node.path,
        title,
        preview: options?.preview ?? true,
      },
    });
  }, [showContent]);

  /** A Bulk Trades listing in its own tab (reused when already open), so several can stay open side by side. */
  const openTradeListing = useCallback((id: string, title?: string) => {
    showContent();
    const path = tradeListingPath(id);
    dispatch({ type: "openContent", tab: { id: path, kind: "trade-listing", path, title: title || "Listing", preview: false } });
  }, [showContent]);

  // Resizable sidebar widths (desktop only; persisted in localStorage).
  // Use static defaults so server and client match on first render (avoid hydration mismatch).
  // New default is compact (icon-only); user can drag to expand into full mode.
  const [leftSidebarWidth, setLeftSidebarWidth] = useState(LEFT_SIDEBAR_COMPACT_WIDTH);
  const [rightPanelWidth, setRightPanelWidth] = useState(520);
  useEffect(() => {
    const left = window.localStorage.getItem(STORAGE_LEFT);
    const nLeft = left ? parseInt(left, 10) : NaN;
    if (Number.isFinite(nLeft)) {
      // Snap loaded width into a valid mode (compact or full range).
      const snapped =
        nLeft < LEFT_SIDEBAR_COMPACT_THRESHOLD
          ? LEFT_SIDEBAR_COMPACT_WIDTH
          : clamp(nLeft, LEFT_SIDEBAR_FULL_MIN, LEFT_SIDEBAR_MAX);
      setLeftSidebarWidth(snapped);
    }
    const right = window.localStorage.getItem(STORAGE_RIGHT_PANEL);
    const nRight = right ? parseInt(right, 10) : NaN;
    if (Number.isFinite(nRight)) {
      setRightPanelWidth(clamp(nRight, RIGHT_PANEL_MIN, RIGHT_PANEL_MAX));
    }
    const collapsed = window.localStorage.getItem(STORAGE_RIGHT_PANEL_COLLAPSED);
    if (collapsed === "0") {
      setRightPanelCollapsed(false);
    }
    if (isDesktopWorkspaceViewport()) {
      const chatCollapsed = window.localStorage.getItem(STORAGE_CHAT_PANEL_COLLAPSED);
      if (chatCollapsed === "1") {
        setChatPanelCollapsed(true);
      }
      const treeCollapsed = window.localStorage.getItem(STORAGE_FILE_TREE_COLLAPSED);
      if (treeCollapsed === "1") {
        setFileTreeCollapsed(true);
      }
    }
    // Direct mail links must reveal the page, even in a fresh workspace.
    if (new URLSearchParams(window.location.search).get("crm") === "inbox") {
      setRightPanelCollapsed(false);
      setRightPanelWidth(clamp(window.innerWidth - LEFT_SIDEBAR_COMPACT_WIDTH - CENTER_PANEL_MIN, RIGHT_PANEL_MIN, RIGHT_PANEL_MAX));
      showContent();
    }
  }, [isMobile, showContent]);

  // Whether the left sidebar is in compact (icon-only) mode.
  const isLeftSidebarCompact = leftSidebarWidth < LEFT_SIDEBAR_FULL_MIN;
  const reservedLeftSidebarWidth = !isMobile && !leftSidebarCollapsed ? leftSidebarWidth : 0;
  const availableRightPanelMaxWidth = useMemo(() => {
    const totalWidth = layoutWidth || (typeof window !== "undefined" ? window.innerWidth : 0);
    if (!totalWidth) {
      return rightPanelWidth;
    }
    return clamp(
      totalWidth - reservedLeftSidebarWidth - (chatPanelCollapsed ? 0 : CHAT_RAIL_WIDTH),
      RIGHT_PANEL_MIN,
      RIGHT_PANEL_MAX,
    );
  }, [chatPanelCollapsed, layoutWidth, reservedLeftSidebarWidth, rightPanelWidth]);
  // Right panel width contract — three values, three concerns:
  //   - rightPanelWidth          → user's saved preference (persisted to localStorage,
  //                                only mutated by the resize handle). Never used as a
  //                                rendered width directly.
  //   - renderedRightPanelWidth  → preference clamped to currently-available space.
  //                                Used as the inner content width so right-panel pages
  //                                instantly reflow when the left sidebar opens/closes,
  //                                instead of overflowing and getting clipped by the
  //                                outer aside's overflow-hidden.
  //   - effectiveRightPanelWidth → renderedRightPanelWidth, but 0 while collapsed.
  //                                Used as the OUTER aside width so collapse animates
  //                                smoothly (outer wipes over inner; inner stays at
  //                                rendered width during the 200ms transition).
  const renderedRightPanelWidth = chatPanelCollapsed
    ? availableRightPanelMaxWidth
    : Math.min(rightPanelWidth, availableRightPanelMaxWidth);
  const effectiveRightPanelWidth = rightPanelCollapsed ? 0 : renderedRightPanelWidth;
  // The chat squeezed to a sliver beside a wide page shows as a rail; a click or a drag brings it back.
  const chatAsRail = !isNarrow && !chatPanelCollapsed && !rightPanelCollapsed && layoutWidth > 0
    && layoutWidth - reservedLeftSidebarWidth - effectiveRightPanelWidth < CHAT_RAIL_THRESHOLD;
  const widenChat = useCallback(() => {
    const totalWidth = layoutRef.current?.clientWidth ?? window.innerWidth;
    setRightPanelWidth(clamp(totalWidth - reservedLeftSidebarWidth - CENTER_PANEL_MIN, RIGHT_PANEL_MIN, RIGHT_PANEL_MAX));
  }, [reservedLeftSidebarWidth]);

  // Snap-aware resize handler: dragging below the compact threshold snaps to icon mode;
  // dragging into the gap between threshold and full min snaps to full min.
  const handleLeftSidebarResize = useCallback((w: number) => {
    if (w < LEFT_SIDEBAR_COMPACT_THRESHOLD) {
      setLeftSidebarWidth(LEFT_SIDEBAR_COMPACT_WIDTH);
    } else if (w < LEFT_SIDEBAR_FULL_MIN) {
      setLeftSidebarWidth(LEFT_SIDEBAR_FULL_MIN);
    } else {
      setLeftSidebarWidth(clamp(w, LEFT_SIDEBAR_FULL_MIN, LEFT_SIDEBAR_MAX));
    }
  }, []);

  // Toggle handler for keyboard shortcut and the sidebar's expand/collapse button.
  const toggleLeftSidebarCompact = useCallback(() => {
    setLeftSidebarWidth((current) =>
      current < LEFT_SIDEBAR_FULL_MIN ? LEFT_SIDEBAR_FULL_DEFAULT : LEFT_SIDEBAR_COMPACT_WIDTH,
    );
  }, []);
  useEffect(() => {
    window.localStorage.setItem(STORAGE_LEFT, String(leftSidebarWidth));
  }, [leftSidebarWidth]);
  useEffect(() => {
    window.localStorage.setItem(STORAGE_RIGHT_PANEL, String(rightPanelWidth));
  }, [rightPanelWidth]);
  useEffect(() => {
    if (suspendPanelLayoutPersistence) return;
    window.localStorage.setItem(STORAGE_RIGHT_PANEL_COLLAPSED, rightPanelCollapsed ? "1" : "0");
  }, [rightPanelCollapsed, suspendPanelLayoutPersistence]);
  useEffect(() => {
    if (suspendPanelLayoutPersistence) return;
    if (isDesktopWorkspaceViewport()) {
      window.localStorage.setItem(STORAGE_CHAT_PANEL_COLLAPSED, chatPanelCollapsed ? "1" : "0");
    }
  }, [chatPanelCollapsed, isMobile, suspendPanelLayoutPersistence]);
  useEffect(() => {
    if (suspendPanelLayoutPersistence) return;
    if (isDesktopWorkspaceViewport()) {
      window.localStorage.setItem(STORAGE_FILE_TREE_COLLAPSED, fileTreeCollapsed ? "1" : "0");
    }
  }, [fileTreeCollapsed, isMobile, suspendPanelLayoutPersistence]);
  useEffect(() => {
    if (chatPanelCollapsed && isDesktopWorkspaceViewport()) {
      document.getElementById("workspace-show-chat")?.focus();
    }
  }, [chatPanelCollapsed, isMobile]);

  // Keyboard shortcuts: Cmd+B = toggle left sidebar, Cmd+Shift+B = toggle right sidebar, Cmd+J = toggle terminal
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      const mod = e.metaKey || e.ctrlKey;
      const key = e.key.toLowerCase();

      if (mod && key === "b") {
        e.preventDefault();
        if (e.shiftKey) {
          if (!window.matchMedia("(min-width: 1024px)").matches) {
            setNarrowPane((pane) => pane === "content" ? "chat" : "content");
          } else {setRightPanelCollapsed((v) => !v);}
        } else if (!window.matchMedia("(min-width: 768px)").matches) {
          setNarrowPane((pane) => pane === "sidebar" ? "chat" : "sidebar");
        } else {
          setLeftSidebarCollapsed((v) => !v);
        }
        return;
      }

      if (mod && key === "e" && !e.shiftKey && !e.altKey) {
        e.preventDefault();
        setFileTreeCollapsed((v) => !v);
        return;
      }

      if (mod && key === "j" && !e.shiftKey && !e.altKey) {
        e.preventDefault();
        setTerminalOpen((v) => !v);
        return;
      }

      if (mod && key === "w" && !e.shiftKey && !e.altKey) {
        e.preventDefault();
        tabCloseActiveRef.current?.();
        return;
      }
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, []);

  // Derive file context for chat sidebar directly from activePath (stable across loading).
  // Exclude reserved virtual paths (~chats, ~cron, etc.) where file-scoped chat is irrelevant.
  const fileContext = useMemo(() => {
    if (!activePath) { return undefined; }
    // v3: include virtual paths (~crm/*, ~cloud, ~skills, ~cron, etc.) so
    // the agent is aware when the user is viewing CRM tables, cloud settings, etc.
    const filename = (() => {
      if (activePath.startsWith("~crm/")) {
        const view = activePath.slice("~crm/".length);
        return `CRM ${view.charAt(0).toUpperCase()}${view.slice(1)}`;
      }
      if (activePath === "~cloud") return "Cloud settings";
      if (activePath.startsWith("~platform-admin/")) {
        return inferContentTabTitle(activePath);
      }
      if (activePath === "~skills") return "Skills store";
      if (activePath === "~cron") return "Cron dashboard";
      if (activePath.startsWith("~cron/")) return `Cron job ${activePath.slice("~cron/".length)}`;
      return activePath.split("/").pop() || activePath;
    })();
    const isDirectory =
      activeContentTab?.kind === "directory" ||
      activeContentTab?.kind === "browse" ||
      isVirtualPath(activePath) ||
      activeContentTab?.kind === "crm-inbox" ||
      activeContentTab?.kind === "crm-calendar";
    return { path: activePath, filename, isDirectory, tableSelection: tableSelectionContext ?? undefined };
  }, [activePath, activeContentTab?.kind, tableSelectionContext]);

  // Legacy chat streaming callback. Disk changes are routed by the workspace
  // watcher directly to RightPanelContent's cache owner, with dirty protection.
  const handleFileChanged = useCallback((_newContent: string) => {}, []);

  const refreshContext = useCallback(async () => {
    try {
      const res = await fetch("/api/workspace/context");
      const data = await res.json();
      setContext(data);
    } catch {
      // ignore
    }
  }, []);

  // Fetch workspace context on mount
  useEffect(() => {
    void refreshContext();
  }, [refreshContext]);

  // Fetch chat sessions
  // v3: keep file-scoped sessions too — the per-file session strip is gone, so
  // every non-subagent chat lives in the unified history dropdown now.
  const fetchSessions = useCallback(async () => {
    setSessionsLoading(true);
    try {
      const res = await fetch("/api/web-sessions?includeAll=true");
      const data = await res.json();
      const all: WebSession[] = data.sessions ?? [];
      setSessions(all);
    } catch {
      // ignore
    } finally {
      setSessionsLoading(false);
    }
  }, []);

  useEffect(() => {
    void fetchSessions();
  }, [fetchSessions, sidebarRefreshKey]);

  const refreshSessions = useCallback(() => {
    setSidebarRefreshKey((k) => k + 1);
  }, []);

  // Fetch gateway channel sessions
  const fetchGatewaySessions = useCallback(async () => {
    try {
      const res = await fetch("/api/gateway/sessions");
      const data = await res.json();
      const sessions: SidebarGatewaySession[] = (data.sessions ?? []).map(
        (s: { sessionKey: string; sessionId: string; channel: string; origin?: { label?: string; provider?: string }; updatedAt: number }) => ({
          sessionKey: s.sessionKey,
          sessionId: s.sessionId,
          channel: s.channel,
          title: s.origin?.label || `${s.channel.charAt(0).toUpperCase() + s.channel.slice(1)} Session`,
          updatedAt: s.updatedAt,
          origin: s.origin,
        }),
      );
      setGatewaySessions(sessions);
    } catch { /* ignore */ }
  }, []);

  useEffect(() => {
    return startVisiblePoll(fetchGatewaySessions, { everyMs: 60_000 });
  }, [fetchGatewaySessions]);

  const handleWorkspaceChanged = useCallback(() => {
    void refreshCrmNavigation(true);
    resetWorkspaceStateOnSwitch({
      setBrowseDir,
      clearActiveContent: () => dispatch({ type: "activateContent", id: null }),
      setActiveSessionId,
      setActiveSubagentKey,
      resetMainChat: () => {
        chatPanelRefs.current = {};
        setChatRuntimeSnapshots({});
        setChatRunsSnapshot(createChatRunsSnapshot({ parentRuns: [], subagents: [] }));
        setStreamingSessionIds(new Set());
        setSubagents([]);
        dispatch({ type: "replace", state: ensureChatPresent(EMPTY_TABS_STATE) });
      },
      replaceUrlToRoot: () => {
        // URL sync effect will write the correct URL after state is cleared.
      },
      reconnectWorkspaceWatcher,
      refreshSessions,
      refreshContext: () => {
        void refreshContext();
      },
    });
  }, [reconnectWorkspaceWatcher, refreshContext, refreshSessions, router, setBrowseDir, refreshCrmNavigation]);

  // The server withdrew access to a conversation: close every tab for it (pinned too) and forget its list state.
  const handleAccessRevoked = useCallback((key: string) => {
    dispatch({ type: "closeChatsForSession", sessionId: key, includePinned: true });
    setActiveSessionId((current) => current === key ? null : current);
    hermesChats.revoke(key);
  }, [hermesChats.revoke]);

  const handleDeleteSession = useCallback(
    async (sessionId: string) => {
      if (hermesChats.enabled) {
        // The server decides again; the control is just not offered, or run, without a verified delete grant.
        const target = hermesChats.listing?.sessions.find((row) => row.key === sessionId) ?? (hermesChats.selected?.key === sessionId ? hermesChats.selected : undefined);
        if (target?.access?.canDelete !== true) return;
        const res = await fetch(`/api/hermes/conversations/${encodeURIComponent(sessionId)}`, { method: "DELETE" });
        if (!res.ok) return;
        dispatch({ type: "closeChatsForSession", sessionId });
        setActiveSessionId((current) => current === sessionId ? null : current);
        hermesChats.revoke(sessionId);
        return;
      }
      const res = await fetch(`/api/web-sessions/${sessionId}`, { method: "DELETE" });
      if (!res.ok) {return;}
      const closedTabIds = new Set(
        tabsStateRef.current.chatTabs
          .filter((tab) => tab.sessionId === sessionId || tab.parentSessionId === sessionId)
          .map((tab) => tab.id),
      );
      // The reducer's `closeChatsForSession` automatically re-creates a draft
      // when the deletion would empty the chat strip, preserving the
      // ensureChatPresent invariant.
      dispatch({ type: "closeChatsForSession", sessionId });
      setChatRuntimeSnapshots((prev) => {
        let next = prev;
        for (const tabId of closedTabIds) {
          next = removeChatRuntimeSnapshot(next, tabId);
        }
        return next;
      });
      if (activeSessionId === sessionId) {
        const remaining = sessions.filter((s) => s.id !== sessionId);
        if (remaining.length > 0) {
          openSessionChatTab(remaining[0].id, remaining[0].title);
        } else {
          openBlankChatTab();
        }
      }
      void fetchSessions();
    },
    [activeSessionId, sessions, fetchSessions, openBlankChatTab, openSessionChatTab, hermesChats],
  );

  const handleRenameSession = useCallback(
    async (sessionId: string, newTitle: string) => {
      if (hermesChats.enabled) {
        const row = hermesChats.listing?.sessions.find((entry) => entry.key === sessionId);
        if (row) await hermesChats.rename(row, newTitle);
        return;
      }
      await fetch(`/api/web-sessions/${sessionId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title: newTitle }),
      });
      void fetchSessions();
    },
    [fetchSessions, hermesChats],
  );

  // Poll for parent/subagent run state so tabs and sidebars can reflect
  // background activity across all open chats.
  useEffect(() => {
    let cancelled = false;
    let busy = true;
    const poll = async () => {
      try {
        const res = await fetch("/api/chat/runs");
        if (cancelled) {return;}
        const data = await res.json();
        const parentRuns: Array<{ sessionId: string; status: "running" | "waiting-for-subagents" | "completed" | "error" }> = data.parentRuns ?? [];
        const nextSubagents: SubagentSpawnInfo[] = data.subagents ?? [];
        busy = parentRuns.length > 0 || nextSubagents.some((sa) => sa.status === "running");
        const ids = parentRuns
          .filter((run) => run.status === "running" || run.status === "waiting-for-subagents")
          .map((run) => run.sessionId);
        setChatRunsSnapshot(createChatRunsSnapshot({
          parentRuns,
          subagents: nextSubagents.map((subagent) => ({
            childSessionKey: subagent.childSessionKey,
            status: subagent.status ?? "completed",
          })),
        }));
        setSubagents(nextSubagents);
        setStreamingSessionIds((prev) => {
          // Only update state if the set actually changed (avoid re-renders).
          if (prev.size === ids.length && ids.every((id) => prev.has(id))) {return prev;}
          return new Set(ids);
        });
      } catch {
        // ignore
      }
    };
    // Visible tabs only, never overlapping, and slower while no run is active.
    const stop = startVisiblePoll(poll, { everyMs: 3_000, idle: () => !busy, idleEveryMs: 15_000 });
    return () => { cancelled = true; stop(); };
  }, []);

  // Fetch cron jobs for sidebar
  const fetchCronJobs = useCallback(async () => {
    try {
      const res = await fetch("/api/cron/jobs");
      const data: CronJobsResponse = await res.json();
      setCronJobs(data.jobs ?? []);
    } catch {
      // ignore - cron might not be configured
    }
  }, []);

  useEffect(() => {
    return startVisiblePoll(fetchCronJobs, { everyMs: 60_000 });
  }, [fetchCronJobs]);

  // Closing the entry-detail panel is mutually exclusive with opening any
  // content tab. We dispatch this alongside `openContent`/`activateContent`
  // so the panel doesn't float on top of newly-loaded content.
  const closeEntryModalIfOpen = useCallback(() => {
    setEntryModal((prev) => (prev ? null : prev));
  }, []);

  // Whether DuckDB is missing — surfaced from `useTabContent` via
  // `RightPanelContent` so the placeholder UI can react.
  const handleDuckDBMissing = useCallback(() => {
    // The render layer reads `content.kind === "duckdb-missing"` and shows
    // the install prompt. Nothing extra to do here.
  }, []);

  // Open the right panel and widen it so the chat stays at its min width.
  // Used when the user clicks something that needs the right panel to be visible.
  const ensureRightPanelOpenWide = useCallback((options?: { width?: number }) => {
    showContent();
    if (typeof window === "undefined") {
      setRightPanelCollapsed(false);
      return;
    }
    const totalWidth = layoutRef.current?.clientWidth ?? window.innerWidth;
    const ideal = totalWidth - reservedLeftSidebarWidth - CENTER_PANEL_MIN;
    const wideTarget = clamp(options?.width ? Math.min(ideal, options.width) : ideal, RIGHT_PANEL_MIN, RIGHT_PANEL_MAX);
    setRightPanelCollapsed(false);
    setRightPanelWidth((current) => (options?.width ? wideTarget : Math.max(current, wideTarget)));
  }, [reservedLeftSidebarWidth, showContent]);

  const handleNavigate = useCallback(
    (
      target:
        | "cloud"
        | "skills"
        | "cron"
        | "crm-people"
        | "crm-companies"
        | "crm-campaigns"
        | "crm-home"
        | "crm-leaderboard"
        | "crm-relay"
        | "crm-inbox"
        | "crm-calendar"
        | "crm-demand"
        | "trades-preview"
        | "platform-jules-stats"
        | "platform-proposals"
        | "platform-listings"
        | "platform-accounts"
        | "platform-buyer-reviews"
        | "platform-messages"
        | "platform-payout-reviews"
        | "platform-transactions",
    ) => {
      // Make sure the right panel is open and wide enough to actually use
      // when the user clicks one of the data tabs (People, Companies, etc.).
      // The active route applies any full-view policy after the tab changes.
      ensureRightPanelOpenWide();

      // People / Companies / Campaigns render through the standard ObjectView pipeline
      // (same path as `?path=<custom-object>`), so the toolbar, table, saved
      // views, and column controls match every other CRM object.
      if (target === "crm-people" || target === "crm-companies" || target === "crm-campaigns") {
        const objectName = target === "crm-people" ? "people" : target === "crm-companies" ? "company" : "campaign";
        const node = resolveCrmObjectNode(tree, objectName);
        // preview: false → each left-sidebar click opens a NEW persistent
        // tab instead of replacing the existing preview tab. If the tab is
        // already open, the reducer focuses it.
        openTabForNode(node, { preview: false });
        closeEntryModalIfOpen();
        return;
      }

      // Map sidebar nav targets directly to content tabs in the new model.
      const config = {
        cloud: { path: "~cloud", name: "Cloud" },
        skills: { path: "~skills", name: "Skills" },
        cron: { path: "~cron", name: "Cron" },
        "crm-inbox": { path: "~crm/inbox", name: "Mail" },
        "crm-home": { path: "~crm/home", name: "Home" },
        "crm-leaderboard": { path: "~crm/leaderboard", name: "Leaderboard" },
        "crm-relay": { path: "~crm/relay", name: "Relay" },
        "crm-calendar": { path: "~crm/calendar", name: "Calendar" },
        "crm-demand": { path: "~crm/demand", name: "Demand" },
        "trades-preview": { path: TRADES_PREVIEW_PATH, name: "Bulk Trades" },
        "platform-jules-stats": { path: "~platform-admin/jules-stats", name: "Jules" },
        "platform-proposals": { path: "~platform-admin/proposals", name: "Recycler selection" },
        "platform-listings": { path: "~platform-admin/listings", name: "Listings" },
        "platform-accounts": { path: "~platform-admin/accounts", name: "Accounts" },
        "platform-buyer-reviews": { path: "~platform-admin/buyer-reviews", name: "Buyer reviews" },
        "platform-messages": { path: "~platform-admin/messages", name: "Message monitoring" },
        "platform-payout-reviews": { path: "~platform-admin/payout-reviews", name: "Payout reviews" },
        "platform-transactions": { path: "~platform-admin/transactions", name: "Transactions" },
      }[target];
      openTabForNode({ path: config.path, name: config.name, type: "folder" }, { preview: false });
      closeEntryModalIfOpen();
    },
    [openTabForNode, tree, ensureRightPanelOpenWide, closeEntryModalIfOpen],
  );

  const handleNodeSelect = useCallback(
    (node: TreeNode) => {
      // --- Browse-mode: detect special OpenClaw directories ---
      // When the user clicks a known OpenClaw folder while browsing the
      // filesystem, switch back to workspace mode or show the appropriate
      // dashboard instead of showing raw files.
      if (browseDir && isAbsolutePath(node.path)) {
        // Clicking the workspace root → restore full workspace mode
        if (workspaceRoot && node.path === workspaceRoot) {
          setBrowseDir(null);
          return;
        }
        if (openclawDir) {
          // Clicking any web-chat directory → switch to workspace mode & open chats
          if (openclawDir && node.path.startsWith(openclawDir + "/web-chat")) {
            setBrowseDir(null);
            dispatch({ type: "activateContent", id: null });
            openBlankChatTab();
            return;
          }
        }
        // Clicking a folder in browse mode → navigate into it so the tree
        // is fetched fresh, AND show it in the main panel with the chat sidebar.
        // The browse tab keys off `browse:<absolute-path>` so successive
        // browse navigation reuses the same slot.
        if (node.type === "folder") {
          showContent();
          setBrowseDir(node.path);
          dispatch({
            type: "openContent",
            tab: {
              id: contentTabIdFor("browse", node.path, { browsePath: node.path }),
              kind: "browse",
              path: node.path,
              title: node.name,
              meta: { browsePath: node.path },
              preview: true,
            },
          });
          closeEntryModalIfOpen();
          return;
        }
      }

      // --- Virtual path handlers (workspace mode) ---
      if (node.path.startsWith("~chats/")) {
        const sessionId = node.path.slice("~chats/".length);
        openSessionChatTab(sessionId);
        return;
      }
      if (node.path === "~chats") {
        openBlankChatTab();
        return;
      }
      if (node.path === "~skills") { handleNavigate("skills"); return; }
      if (node.path === "~cloud") { handleNavigate("cloud"); return; }
      if (node.path === "~cron" || node.path.startsWith("~cron/")) {
        openTabForNode(node);
        closeEntryModalIfOpen();
        return;
      }
      // Workspace-mode folders are expanded/collapsed inline in the sidebar
      // tree — don't open them in the main content panel.
      if (node.type === "folder") {
        if (node.truncated && workspaceRoot) {
          showContent();
          const absolutePath = `${workspaceRoot.replace(/\/$/, "")}/${node.path}`;
          setBrowseDir(absolutePath);
          dispatch({
            type: "openContent",
            tab: {
              id: contentTabIdFor("browse", absolutePath, { browsePath: absolutePath }),
              kind: "browse",
              path: absolutePath,
              title: node.name,
              meta: { browsePath: absolutePath },
              preview: true,
            },
          });
          closeEntryModalIfOpen();
        }
        return;
      }
      if (!isMobile && node.type === "object" && (node.name === "project" || node.name === "work_task")) {
        setChatPanelCollapsed(true);
        setFileTreeCollapsed(true);
        setRightPanelCollapsed(false);
      }
      openTabForNode(node);
      closeEntryModalIfOpen();
    },
    [openBlankChatTab, openSessionChatTab, openTabForNode, browseDir, workspaceRoot, openclawDir, setBrowseDir, handleNavigate, closeEntryModalIfOpen, showContent],
  );

  // Tab handler callbacks — pure dispatches into the tabs reducer.
  const handleTabActivate = useCallback((tabId: string) => {
    // ids are unique across content + chat tabs.
    const isContent = tabsStateRef.current.contentTabs.some((t) => t.id === tabId);
    if (isContent) {
      closeEntryModalIfOpen();
      dispatch({ type: "activateContent", id: tabId });
    } else {
      dispatch({ type: "activateChat", id: tabId });
    }
  }, [closeEntryModalIfOpen]);

  const handleTabClose = useCallback((tabId: string) => {
    const isContent = tabsStateRef.current.contentTabs.some((t) => t.id === tabId);
    if (isContent) {
      dispatch({ type: "closeContent", id: tabId });
    } else {
      dispatch({ type: "closeChat", id: tabId });
    }
  }, []);

  // Keep ref in sync so keyboard shortcut can close active tab
  useEffect(() => {
    tabCloseActiveRef.current = () => {
      if (tabsState.activeContentId) {
        handleTabClose(tabsState.activeContentId);
      } else if (tabsState.activeChatId) {
        handleTabClose(tabsState.activeChatId);
      }
    };
  }, [tabsState.activeContentId, tabsState.activeChatId, handleTabClose]);

  const handleTabCloseOthers = useCallback((tabId: string) => {
    const isContent = tabsStateRef.current.contentTabs.some((t) => t.id === tabId);
    if (isContent) {
      dispatch({ type: "closeOtherContent", id: tabId });
    }
  }, []);

  const handleTabCloseToRight = useCallback((tabId: string) => {
    const isContent = tabsStateRef.current.contentTabs.some((t) => t.id === tabId);
    if (isContent) {
      dispatch({ type: "closeContentToRight", id: tabId });
    }
  }, []);

  const handleTabCloseAll = useCallback(() => {
    dispatch({ type: "closeAllContent" });
    setActiveSessionId(null);
    setActiveSubagentKey(null);
    setEntryModal(null);
  }, []);

  const handleTabReorder = useCallback((tabId: string, _from: number, to: number) => {
    const isContent = tabsStateRef.current.contentTabs.some((t) => t.id === tabId);
    if (isContent) {
      dispatch({ type: "promoteContent", id: tabId });
      dispatch({ type: "reorderContent", id: tabId, toIndex: to });
    }
  }, []);

  const handleTabTogglePin = useCallback((tabId: string) => {
    const isContent = tabsStateRef.current.contentTabs.some((t) => t.id === tabId);
    if (isContent) {
      dispatch({ type: "togglePinContent", id: tabId });
    } else {
      dispatch({ type: "togglePinChat", id: tabId });
    }
  }, []);

  // Open inline file-path mentions from chat in a new workspace tab.
  const handleFilePathClickFromChat = useCallback(
    async (rawPath: string, options?: { title?: string }) => {
      const inputPath = normalizeChatPath(rawPath);
      if (!inputPath) {return false;}

      // Mail draft artifacts open as their own content tab, not as a file.
      if (parseMailDraftPath(inputPath)) {
        openTabForNode({ path: inputPath, name: options?.title || "Email draft", type: "folder" }, { preview: false });
        ensureRightPanelOpenWide({ width: MAIL_DRAFT_PANEL_WIDTH });
        return true;
      }

      if (parseMailMessagePath(inputPath)) {
        openTabForNode({ path: inputPath, name: options?.title || "Email", type: "folder" }, { preview: false });
        ensureRightPanelOpenWide({ width: MAIL_DRAFT_PANEL_WIDTH });
        return true;
      }

      try {
        const node = await resolveWorkspaceFileReference(inputPath, tree, workspaceRoot);
        if (!node) return false;
        handleNodeSelect(node);
        ensureRightPanelOpenWide();
        return true;
      } catch {
        return false;
      }
    },
    [tree, handleNodeSelect, workspaceRoot, ensureRightPanelOpenWide, isMobile, openTabForNode],
  );

  // Paths that should stay out of the CRM nav because they already have
  // dedicated product pages. The file tree itself should show every table.
  const CRM_HIDDEN_TREE_PATHS = useMemo(() => new Set([
    "people",
    "company",
    "companies",
    "campaign",
    "email_thread",
    "email_message",
    "calendar_event",
    "interaction",
  ]), []);
  const enhancedTree = tree;
  // The sidebar-nav version: only strips the hardcoded CRM tables (which
  // have their own dedicated pages) so custom objects like `task` still
  // show up under "Home" as dynamic CRM entries.
  const sidebarNavTree = useMemo(
    () => crmNavigationTree.filter((node) => !CRM_HIDDEN_TREE_PATHS.has(node.path)),
    [crmNavigationTree, CRM_HIDDEN_TREE_PATHS],
  );

  // Compute the effective parentDir for ".." navigation.
  // In browse mode: use browseParentDir from the API.
  // In workspace mode: use the parent of the workspace root (allows escaping workspace).
  const effectiveParentDir = useMemo(() => {
    if (browseDir) {
      return browseParentDir;
    }
    // In workspace mode, allow ".." to go up from workspace root
    if (workspaceRoot) {
      const parent = workspaceRoot === "/" ? null : workspaceRoot.split("/").slice(0, -1).join("/") || "/";
      return parent;
    }
    return null;
  }, [browseDir, browseParentDir, workspaceRoot]);

  // Handle ".." navigation
  const handleNavigateUp = useCallback(() => {
    if (effectiveParentDir != null) {
      setBrowseDir(effectiveParentDir);
    }
  }, [effectiveParentDir, setBrowseDir]);

  // Return to workspace mode
  const handleGoHome = useCallback(() => {
    setBrowseDir(null);
  }, [setBrowseDir]);

  // Navigate to the main chat / home panel. v3: does not touch right panel state.
  const handleGoToChat = useCallback(() => {
    setActiveSessionId(null);
    setActiveSubagentKey(null);
    setActiveGatewaySessionKey(null);
    // Ensure a draft chat tab is present and focus it; the reducer's
    // `ensureChatPresent` handles the empty-strip case.
    const drafts = tabsStateRef.current.chatTabs.filter((t) => t.variant === "draft");
    if (drafts.length === 0) {
      const tab = createDraftChatTab();
      dispatch({ type: "openChat", tab: { ...tab, preview: true } });
    } else {
      dispatch({ type: "activateChat", id: drafts[0].id });
    }
  }, []);

  // Insert a file mention into the chat editor when a sidebar item is dropped on the chat input.
  const handleSidebarExternalDrop = useCallback((node: TreeNode) => {
    chatRef.current?.insertFileMention?.(node.name, node.path);
  }, []);

  // Handle file search selection: navigate sidebar to the file's location and open it
  const handleFileSearchSelect = useCallback(
    (item: { name: string; path: string; type: string }) => {
      const itemPath = browseDir == null && workspaceRoot && item.path.startsWith(workspaceRoot + "/")
        ? item.path.slice(workspaceRoot.length + 1)
        : item.path;
      const node: TreeNode = {
        name: item.name,
        path: itemPath,
        type: item.type as TreeNode["type"],
      };
      if (item.type === "folder" && browseDir != null) {
        setBrowseDir(item.path);
      } else if (item.type !== "folder" && browseDir != null) {
        const parentOfFile = item.path.split("/").slice(0, -1).join("/") || "/";
        setBrowseDir(parentOfFile);
      }
      openTabForNode(node);
      closeEntryModalIfOpen();
    },
    [browseDir, workspaceRoot, setBrowseDir, openTabForNode, closeEntryModalIfOpen],
  );

  // (URL sync moved below into the single bidirectional projection.)

  // Terminal URL sync — independent of workspace hydration so it works app-wide.
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const current = params.get("terminal") === "1";
    if (current === terminalOpen) return;
    if (terminalOpen) {
      params.set("terminal", "1");
    } else {
      params.delete("terminal");
    }
    const qs = params.toString();
    const url = qs ? `/?${qs}` : "/";
    window.history.replaceState(window.history.state, "", url);
  }, [terminalOpen]);

  // Open entry modal handler
  const handleOpenEntry = useCallback(
    (objectName: string, entryId: string, relatedObjectId?: string) => {
      showContent();
      // People, Company and Campaign entries have dedicated pages; other
      // objects keep the side-panel modal. Profiles return to their object list.
      //
      // Routing precedence:
      //   1. `relatedObjectId` (when provided by a relation chip) is the
      //      authoritative signal — comparing against the seed CRM object
      //      IDs avoids false positives where a custom user object happens
      //      to be named "company" / "companies" / "people".
      //   2. Fallback to raw `objectName` matching for direct nav (URL
      //      hydration, sidebar Companies/People entries) where no
      //      relation field id is available.
      const isSeedPerson = relatedObjectId
        ? isSeedPeopleObjectId(relatedObjectId)
        : objectName === "people";
      const isSeedCompany = relatedObjectId
        ? isSeedCompanyObjectId(relatedObjectId)
        : objectName === "company" || objectName === "companies";
      if (isSeedPerson) {
        // Person profile is its own content tab kind; the URL effect serializes
        // the open profile back to `?entry=people:<id>` automatically.
        dispatch({
          type: "openContent",
          tab: {
            id: contentTabIdFor("crm-person", "people", { entryId }),
            kind: "crm-person",
            path: "people",
            title: "Person",
            meta: { entryId },
            preview: true,
          },
        });
        setEntryModal(null);
      } else if (isSeedCompany) {
        dispatch({
          type: "openContent",
          tab: {
            id: contentTabIdFor("crm-company", "company", { entryId }),
            kind: "crm-company",
            path: "company",
            title: "Company",
            meta: { entryId },
            preview: true,
          },
        });
        setEntryModal(null);
      } else if (objectName === "campaign" || objectName === "campaigns") {
        dispatch({
          type: "openContent",
          tab: {
            id: contentTabIdFor("campaigns", "campaign"),
            kind: "campaigns",
            path: "campaign",
            title: "Campaigns",
            meta: { entryId },
            preview: false,
          },
        });
        setEntryModal(null);
      } else {
        // Generic objects keep the side-panel modal flow.
        setEntryModal({ objectName, entryId });
      }
    },
    [showContent],
  );

  // Close entry modal handler — URL sync effect drops `?entry=` automatically.
  const handleCloseEntry = useCallback(() => {
    setEntryModal(null);
  }, []);

  const handleProfileTabChange = useCallback((profileTab: string) => {
    const activeId = tabsStateRef.current.activeContentId;
    if (!activeId) {return;}
    dispatch({ type: "updateContentMeta", id: activeId, meta: { profileTab } });
  }, []);

  // -- URL <-> state bidirectional projection ------------------------------
  //
  // The new model has a SINGLE projection function (`projectUrlState`) and a
  // SINGLE applier (`applyUrlToState`). The URL is a pure derivation of the
  // tabs reducer state plus shell flags; hydration / popstate apply the URL
  // back through the same `applyUrl` action. There is no `lastPushedQs`
  // bookkeeping or `postHydrationRender` flag — both are unnecessary because
  // the reducer is idempotent (re-applying the same URL state is a no-op).

  /** Build a URL kind resolver that uses the live workspace tree. */
  const buildShellUrlState = useCallback(() => ({
    resolveKind: (path: string): ContentTabKind | null => {
      // Generated document links carry exact absolute identity, never aliases.
      const node = isAbsolutePath(path) ? findNode(tree, path) : resolveNode(tree, path);
      if (node) return nodeToContentTabKind(node.type, node.path);
      // Bulk Trades is a CRM object page, whatever folder the file browser is showing.
      if (path === BULK_TRADES_PATH) return "object";
      // CRM legacy paths route through the canonical object names.
      if (path.startsWith("~crm/")) {
        const view = path.slice("~crm/".length).split("/")[0];
        if (view === "people" || view === "companies") return "object";
      }
      if (path.startsWith("~platform-admin/")) return "platform-admin";
      return null;
    },
  }), [tree]);

  // state -> URL: dispatched on every tabs/shell-state change. Compares to
  // `window.location.search` to avoid a circular dependency loop with
  // `useSearchParams`.
  useEffect(() => {
    if (hydrationPhase.current !== "hydrated") return;
    if (postHydrationRender.current) {
      postHydrationRender.current = false;
      return;
    }

    const projected = projectUrlState(tabsState, {
      chatSessionId: activeSessionId,
      chatSubagentKey: activeSubagentKey,
      entryModal,
      browseDir,
      showHidden,
      terminalOpen,
      cron: {
        view: cronView,
        calMode: cronCalMode,
        date: cronDate,
        runFilter: cronRunFilter,
        run: cronRun,
      },
    });
    // Object-view state (search / filters / sort / view / cols / page) is
    // owned by the per-table ObjectView and lives in the URL. The shell
    // doesn't know those values, but it must not stomp them when it
    // re-projects the URL for unrelated state changes. The merge helper
    // carries them over only when the active table path is unchanged so
    // switching tables drops the previous table's view state.
    const current = new URLSearchParams(window.location.search);
    const merged = selectActiveContentTab(tabsState)?.kind === "campaigns"
      ? projected : mergePreservedTableView(projected, current);
    // Bulk Trades owns its record and filter params; keep them while the page is unchanged.
    const nextQs = carryBulkTradesParams(serializeUrlState(merged), current);
    const currentQs = current.toString();
    // Same params in a different order is the same URL; do not add a history entry for it.
    const sorted = (qs: string) => { const p = new URLSearchParams(qs); p.sort(); return p.toString(); };
    if (sorted(nextQs) !== sorted(currentQs)) {
      const url = nextQs ? `/?${nextQs}` : "/";
      router.push(url, { scroll: false });
    }
  }, [
    tabsState,
    activeSessionId,
    activeSubagentKey,
    entryModal,
    browseDir,
    showHidden,
    terminalOpen,
    cronView,
    cronCalMode,
    cronDate,
    cronRunFilter,
    cronRun,
    router,
  ]);

  // URL -> state: hydrate once when tree + tabs have loaded, then re-apply on
  // popstate. Both paths funnel through the reducer's `applyUrl` action.
  useEffect(() => {
    if (hydrationPhase.current !== "init") return;
    if (treeLoading) {return;}
    if (accountId === undefined || tabScope.current.account !== accountId || tabScope.current.workspace !== (workspaceName || null)) return;

    const parsedUrlState = parseUrlState(searchParams);
    // Reloading on a markdown document opens the chat, not the artifact viewer.
    const urlState = isMarkdownPath(parsedUrlState.path) ? { ...parsedUrlState, path: null } : parsedUrlState;
    // A chat-only link needs no tree to resolve, so an empty tree must not block it.
    const chatOnly = !!urlState.chat && !urlState.path && !urlState.crm && !urlState.entry;
    if (tree.length === 0 && !chatOnly && urlState.path !== "campaign"
      && urlState.entry?.objectName !== "campaign" && urlState.entry?.objectName !== "campaigns") {return;}
    const shell = buildShellUrlState();
    dispatch({ type: "applyUrl", url: urlState, shell });
    if (urlState.path || urlState.crm || urlState.entry) {showContent();}

    // Chat-only URLs route to `openChat` so the chat strip can mount the
    // requested session/subagent.
    if (!urlState.path && !urlState.crm && !urlState.entry && urlState.chat) {
      if (urlState.subagent) {
        openSubagentChatTab({
          sessionKey: urlState.subagent,
          parentSessionId: urlState.chat,
          title: "Subagent",
        });
      } else {
        openSessionChatTab(urlState.chat);
      }
    }
    if (urlState.entry && !["people", "company", "companies", "campaign", "campaigns"].includes(urlState.entry.objectName)) {
      setEntryModal(urlState.entry);
    }
    if (urlState.browse) setBrowseDir(urlState.browse);
    if (urlState.hidden) setShowHidden(true);
    if (urlState.terminal) setTerminalOpen(true);
    if (urlState.cronView) setCronView(urlState.cronView);
    if (urlState.cronCalMode) setCronCalMode(urlState.cronCalMode);
    if (urlState.cronDate) setCronDate(urlState.cronDate);
    if (urlState.cronRunFilter) setCronRunFilter(urlState.cronRunFilter);
    if (urlState.cronRun != null) setCronRun(urlState.cronRun);

    postHydrationRender.current = true;
    hydrationPhase.current = "hydrated";
    setHydrated(true);
  // eslint-disable-next-line react-hooks/exhaustive-deps -- runs exactly once
  }, [tree, treeLoading, searchParams, workspaceName, accountId]);

  // popstate: same logic as hydration, but always runs.
  useEffect(() => {
    const handlePopState = () => {
      const urlState = parseUrlState(window.location.search);
      const shell = buildShellUrlState();
      dispatch({ type: "applyUrl", url: urlState, shell });
      if (urlState.path || urlState.crm || urlState.entry) {showContent();}
      else {setNarrowPane("chat");}

      if (!urlState.path && !urlState.crm && !urlState.entry && urlState.chat) {
        if (urlState.subagent) {
          openSubagentChatTab({
            sessionKey: urlState.subagent,
            parentSessionId: urlState.chat,
            title: "Subagent",
          });
        } else {
          openSessionChatTab(urlState.chat);
        }
      }
      if (urlState.entry && !["people", "company", "companies", "campaign", "campaigns"].includes(urlState.entry.objectName)) {
        setEntryModal(urlState.entry);
      } else {
        setEntryModal(null);
      }
      if (urlState.browse) {
        setBrowseDir(urlState.browse);
      } else if (!urlState.path || !isAbsolutePath(urlState.path)) {
        setBrowseDir(null);
      }
      setShowHidden(Boolean(urlState.hidden));
      setTerminalOpen(Boolean(urlState.terminal));
      if (urlState.cronView) setCronView(urlState.cronView);
      if (urlState.cronCalMode) setCronCalMode(urlState.cronCalMode);
      if (urlState.cronDate) setCronDate(urlState.cronDate);
      if (urlState.cronRunFilter) setCronRunFilter(urlState.cronRunFilter);
      if (urlState.cronRun != null) setCronRun(urlState.cronRun);
    };

    window.addEventListener("popstate", handlePopState);
    return () => window.removeEventListener("popstate", handlePopState);
  }, [buildShellUrlState, openSessionChatTab, openSubagentChatTab, setBrowseDir, setShowHidden, showContent]);

  // Cron job detail resolution lives in `useTabContent` now; the cron-job
  // tab's content state derives from the live `cronJobs` array each render,
  // so no separate effect is needed to backfill it after jobs arrive.

  // Handle ?send= URL parameter: open a new chat session and auto-send the message.
  // Used by the "Install DuckDB" button and similar in-app triggers.
  useEffect(() => {
    const sendParam = searchParams.get("send");
    if (!sendParam) {return;}

    // Clear the send param from the URL, preserving other params
    const params = new URLSearchParams(window.location.search);
    params.delete("send");
    const qs = params.toString();
    router.replace(qs ? `/?${qs}` : "/", { scroll: false });

    const tab = openBlankChatTab();
    sendMessageInChatTab(tab.id, sendParam);
  }, [openBlankChatTab, searchParams, router, sendMessageInChatTab]);

  // After onboarding, consume a selected starter template once and use the
  // same blank-chat path as other in-app auto-send entry points.
  useEffect(() => {
    if (searchParams.get("send")) {return;}
    if (
      skillTemplateHandoffCheckedRef.current ||
      skillTemplatePromptSentRef.current
    ) {
      return;
    }
    skillTemplateHandoffCheckedRef.current = true;

    async function consumeSkillTemplatePrompt() {
      try {
        const res = await fetch("/api/onboarding/skill-template/consume", {
          method: "POST",
        });
        if (!res.ok) {return;}
        const data = (await res.json()) as SkillTemplateConsumeResponse;
        if (
          typeof data.prompt !== "string" ||
          !data.prompt.trim() ||
          skillTemplatePromptSentRef.current
        ) {
          return;
        }
        skillTemplatePromptSentRef.current = true;
        const tab = openBlankChatTab();
        sendMessageInChatTab(tab.id, data.prompt);
      } catch {
        // This is a best-effort first-run handoff; the workspace should still load.
      }
    }

    void consumeSkillTemplatePrompt();
  }, [openBlankChatTab, searchParams, sendMessageInChatTab]);

  const formatBreadcrumbSegment = useCallback(
    (segment: string, partialPath: string) => {
      if (isAbsolutePath(partialPath)) return segment;
      const node = resolveNode(tree, partialPath);
      if (node?.type === "object") return displayObjectName(segment);
      return segment;
    },
    [tree],
  );

  const handleBreadcrumbNavigate = useCallback(
    (path: string) => {
      if (!path) {
        dispatch({ type: "activateContent", id: null });
        return;
      }

      // Absolute paths (browse mode): navigate the sidebar directly.
      // Intermediate parent folders aren't in the browse-mode tree, so
      // resolveNode would fail — call setBrowseDir to update the sidebar.
      if (isAbsolutePath(path)) {
        showContent();
        const name = path.split("/").pop() || path;
        setBrowseDir(path);
        dispatch({
          type: "openContent",
          tab: {
            id: contentTabIdFor("browse", path, { browsePath: path }),
            kind: "browse",
            path,
            title: name,
            meta: { browsePath: path },
            preview: true,
          },
        });
        return;
      }

      // Relative paths (workspace mode): resolve and navigate via handleNodeSelect
      // so virtual paths, chat context, etc. are all handled properly.
      const node = resolveNode(tree, path);
      if (node) {
        handleNodeSelect(node);
      }
    },
    [tree, handleNodeSelect, setBrowseDir, showContent],
  );

  // Navigate to an object by name (used by relation links)
  const handleNavigateToObject = useCallback(
    (objectName: string) => {
      function findObjectNode(nodes: TreeNode[]): TreeNode | null {
        for (const node of nodes) {
          if (node.type === "object" && objectNameFromPath(node.path) === objectName) {
            return node;
          }
          if (node.children) {
            const found = findObjectNode(node.children);
            if (found) {return found;}
          }
        }
        return null;
      }
      // CRM objects resolve against the CRM navigation, which is independent of the
      // folder the file browser is showing; the file tree is only the fallback.
      const node = objectName === "campaign"
        ? resolveCrmObjectNode(tree, "campaign")
        : findObjectNode(crmNavigationTree) ?? findObjectNode(tree);
      if (node) {
        ensureRightPanelOpenWide();
        handleNodeSelect(node);
      }
    },
    [tree, crmNavigationTree, handleNodeSelect, ensureRightPanelOpenWide],
  );

  /**
   * Opens Bulk Trades. With an href, opens exactly what it names (trade, demand, supply, tab,
   * filters); without one, opens the Bulk Trades home. The destination goes into the URL first,
   * so the shell's own projection keeps it instead of rewriting it to a bare path.
   */
  /** Opens Trades Preview: the named record or filter, or its home when no href is given. */
  const openTradesPreview = useCallback((href?: string) => {
    const route: Partial<BulkTradesRoute> = href ? parseBulkTradesRoute(new URL(href, window.location.origin).searchParams) : {};
    // A link to one record opens that record in its own tab; the sheet tab keeps its place.
    if (route.listing) { openTradeListing(route.listing); return; }
    // null state: see use-bulk-trades-route.ts (Next ignores a push that carries its own `__NA` state).
    window.history.pushState(null, "", buildBulkTradesUrl(route, new URLSearchParams(window.location.search), TRADES_PREVIEW_PATH));
    handleNavigate("trades-preview");
  }, [handleNavigate, openTradeListing]);
  /** Bulk Trades was retired (22 Oct 2026): its links (trade, demand, supply, filters) open the same record in Trades Preview. */
  const openBulkTrades = openTradesPreview;
  useEffect(() => {
    const redirect = () => {
      if (new URLSearchParams(window.location.search).get("path") === BULK_TRADES_PATH) openTradesPreview(window.location.href);
    };
    redirect();
    window.addEventListener("popstate", redirect);
    return () => window.removeEventListener("popstate", redirect);
  }, [openTradesPreview]);

  /**
   * Unified navigate handler for links in the editor and read mode.
   * Handles /workspace?entry=..., /workspace?path=..., and legacy relative paths.
   */
  const handleEditorNavigate = useCallback(
    (href: string) => {
      // Try parsing as a workspace URL first (/workspace?entry=... or /workspace?path=...)
      const parsed = parseWorkspaceLink(href);
      if (parsed) {
        if (parsed.kind === "entry") {
          handleOpenEntry(parsed.objectName, parsed.entryId);
          return;
        }
        if (parsed.path === "campaign") {
          handleNavigateToObject("campaign");
          return;
        }
        if (isBulkTradesHref(href)) {
          openBulkTrades(href);
          return;
        }
        if (isTradesPreviewHref(href)) {
          openTradesPreview(href);
          return;
        }
        // File/object link -- resolve using the path from the URL
        void handleFilePathClickFromChat(parsed.path);
        return;
      }

      // Never reinterpret an external URL as a legacy fuzzy file/object name.
      if (/^(https?:)?\/\//.test(href)) return;
      // Fallback: treat as a raw relative path (legacy links)
      const node = resolveNode(tree, href);
      if (node) {
        handleNodeSelect(node);
      }
    },
    [tree, handleNodeSelect, handleOpenEntry, handleNavigateToObject, openBulkTrades, openTradesPreview, handleFilePathClickFromChat],
  );

  // Refresh callback for the currently displayed object — exposed via the
  // hook's `refreshActive` callback inside RightPanelContent and surfaced to
  // ObjectView through onRefreshObject below. We hand the hook a ref so the
  // callback can be invoked without re-rendering.
  const refreshActiveRef = useRef<() => void>(() => {});
  const refreshCurrentObject = useCallback(async () => {
    refreshActiveRef.current();
  }, []);
  const handleRefreshActiveChange = useCallback((refresh: () => void) => {
    refreshActiveRef.current = refresh;
  }, []);

  // Auto-refresh the active object tab when the workspace tree updates.
  const prevTreeRef = useRef(tree);
  useEffect(() => {
    if (prevTreeRef.current === tree) return;
    prevTreeRef.current = tree;
    if (activeContentTab?.kind === "object") {
      refreshActiveRef.current();
    }
  }, [tree, activeContentTab?.kind]);

  // Top-level safety net: catch workspace link clicks anywhere in the page
  // to prevent full-page navigation and handle via client-side state instead.
  const handleContainerClick = useCallback(
    (event: React.MouseEvent<HTMLDivElement>) => {
      interceptWorkspaceLinkClick(event, handleEditorNavigate);
    },
    [handleEditorNavigate],
  );

  // Cron navigation handlers — open / focus the appropriate cron tab. The
  // useTabContent hook resolves the actual cron job payload from the live
  // `cronJobs` list, so we only need to dispatch tab changes.
  const handleSelectCronJob = useCallback((jobId: string) => {
    showContent();
    const path = `~cron/${jobId}`;
    dispatch({
      type: "openContent",
      tab: {
        id: contentTabIdFor("cron-job", path, { cronJobId: jobId }),
        kind: "cron-job",
        path,
        title: jobId,
        meta: { cronJobId: jobId },
        preview: true,
      },
    });
  }, [showContent]);

  const handleBackToCronDashboard = useCallback(() => {
    showContent();
    dispatch({
      type: "openContent",
      tab: {
        id: "~cron",
        kind: "cron-dashboard",
        path: "~cron",
        title: "Cron",
        preview: true,
      },
    });
    setCronRunFilter("all");
    setCronRun(null);
  }, [showContent]);

  const handleCronSendCommand = useCallback((message: string) => {
    const tab = openBlankChatTab();
    sendMessageInChatTab(tab.id, message);
  }, [openBlankChatTab, sendMessageInChatTab]);

  // Derive the active session's title for the header / right sidebar
  const activeSessionTitle = useMemo(() => {
    if (!activeSessionId) {return undefined;}
    const s = sessions.find((sess) => sess.id === activeSessionId);
    return s?.title || undefined;
  }, [activeSessionId, sessions]);

  useEffect(() => {
    if (hermesChats.enabled) dispatch({ type: "syncChatTitles", sessions: (hermesChats.listing?.sessions ?? []).map((row) => ({ id: row.key, title: row.title })), subagents: [] });
    else dispatch({ type: "syncChatTitles", sessions, subagents });
  }, [hermesChats.enabled, hermesChats.listing, sessions, subagents]);

  // Promote the active draft chat tab's title to the (newly named) active
  // session title once the backend assigns one.
  useEffect(() => {
    if (!activeSessionTitle || !activeChatTabId) return;
    const active = tabsStateRef.current.chatTabs.find((t) => t.id === activeChatTabId);
    if (active && active.variant !== "subagent" && active.title !== activeSessionTitle) {
      dispatch({ type: "renameChat", id: active.id, title: activeSessionTitle });
    }
  }, [activeSessionTitle, activeChatTabId]);

  const runningSubagentKeys = useMemo(
    () => new Set(subagents.filter((subagent) => subagent.status === "running").map((subagent) => subagent.childSessionKey)),
    [subagents],
  );

  const liveChatTabIds = useMemo(() => {
    const ids = new Set<string>();
    for (const tab of mainChatTabs) {
      const runtime = chatRuntimeSnapshots[tab.id];
      if (runtime?.isStreaming) {
        ids.add(tab.id);
        continue;
      }
      if (tab.sessionKey && (runningSubagentKeys.has(tab.sessionKey) || chatRunsSnapshot.subagentStatuses.get(tab.sessionKey) === "running")) {
        ids.add(tab.id);
        continue;
      }
      if (tab.sessionId && streamingSessionIds.has(tab.sessionId)) {
        ids.add(tab.id);
      }
    }
    return ids;
  }, [chatRunsSnapshot.subagentStatuses, chatRuntimeSnapshots, mainChatTabs, runningSubagentKeys, streamingSessionIds]);

  const optimisticallyStopParentSession = useCallback((sessionId: string) => {
    setStreamingSessionIds((prev) => {
      if (!prev.has(sessionId)) {
        return prev;
      }
      const next = new Set(prev);
      next.delete(sessionId);
      return next;
    });
    setSubagents((prev) => prev.map((subagent) =>
      subagent.parentSessionId === sessionId && subagent.status === "running"
        ? { ...subagent, status: "completed" }
        : subagent,
    ));
    setChatRuntimeSnapshots((prev) => {
      const next: Record<string, ChatTabRuntimeSnapshot> = {};
      for (const [tabId, snapshot] of Object.entries(prev)) {
        next[tabId] = snapshot.sessionId === sessionId
          ? { ...snapshot, isStreaming: false, isReconnecting: false, status: "ready" }
          : snapshot;
      }
      return next;
    });
  }, []);

  const optimisticallyStopSubagent = useCallback((sessionKey: string) => {
    setSubagents((prev) => prev.map((subagent) =>
      subagent.childSessionKey === sessionKey && subagent.status === "running"
        ? { ...subagent, status: "completed" }
        : subagent,
    ));
    setChatRuntimeSnapshots((prev) => {
      const next: Record<string, ChatTabRuntimeSnapshot> = {};
      for (const [tabId, snapshot] of Object.entries(prev)) {
        next[tabId] = snapshot.sessionKey === sessionKey
          ? { ...snapshot, isStreaming: false, isReconnecting: false, status: "ready" }
          : snapshot;
      }
      return next;
    });
  }, []);

  const stopParentSession = useCallback(async (sessionId: string) => {
    optimisticallyStopParentSession(sessionId);
    try {
      await fetch("/api/chat/stop", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sessionId, cascadeChildren: true }),
      });
    } catch {
      // Best-effort optimistic stop; polling will reconcile state.
    }
  }, [optimisticallyStopParentSession]);

  const stopSubagentSession = useCallback(async (sessionKey: string) => {
    optimisticallyStopSubagent(sessionKey);
    try {
      await fetch("/api/chat/stop", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sessionKey }),
      });
    } catch {
      // Best-effort optimistic stop; polling will reconcile state.
    }
  }, [optimisticallyStopSubagent]);

  const handleStopChatTab = useCallback((tabId: string) => {
    const tab = tabsStateRef.current.chatTabs.find((entry) => entry.id === tabId);
    if (!tab) return;
    if (tab.sessionKey) {
      void stopSubagentSession(tab.sessionKey);
      return;
    }
    if (tab.sessionId) {
      void stopParentSession(tab.sessionId);
    }
  }, [stopParentSession, stopSubagentSession]);

  // v3 three-column layout derived values.
  // - Center always renders the chat panel stack (one session at a time in the center).
  // - Right panel renders content tabs (files, CRM, cloud, etc.) in a single unified
  //   tab strip alongside the always-available Files sidebar. When no content tab is
  //   active the content area shows a placeholder while the file tree (if expanded)
  //   lets the user pick something.
  // contentTabs and the chat-tab presence invariants are now enforced by the
  // workspace-tabs reducer itself — there is no trackTab effect to race the
  // tabsState updates, no destructive cleanup effect to wipe activePath, and
  // no always-have-a-chat-tab effect (it lives in `ensureChatPresent` inside
  // the reducer). The previous v3 effects here have been deleted; their
  // intent is preserved by the reducer invariants.

  // Right-panel content tab handlers — pure dispatches.
  const handleContentTabActivate = useCallback((tabId: string) => {
    closeEntryModalIfOpen();
    dispatch({ type: "activateContent", id: tabId });
  }, [closeEntryModalIfOpen]);

  const handleContentTabClose = useCallback((tabId: string) => {
    dispatch({ type: "closeContent", id: tabId });
  }, []);

  // CRM metadata is independent of the current file directory and chat list.
  const customCrmObjects = useMemo(() => collectCrmObjectNodes(sidebarNavTree), [sidebarNavTree]);

  const sidebarCommonProps = {
    conversationFilter: hermesChats.enabled ? { value: hermesChats.filter, profiles: hermesChats.listing?.profiles ?? [], onChange: hermesChats.setFilter } : undefined,
    activePath: null,
    loading: crmNavigationLoading,
    orgName: context?.organization?.name,
    browseDir,
    onFileSearchSelect: handleFileSearchSelect,
    searchFn: searchIndex,
    workspaceRoot,
    onGoToChat: () => { showChat(); handleGoToChat(); },
    activeWorkspace: workspaceName,
    onWorkspaceChanged: handleWorkspaceChanged,
    activeCrmTarget: (
      activeContentTab?.kind === "crm-person" ||
      (activeContentTab?.kind === "object" && activeContentTab.path === "people")
        ? "people" as const
        : activeContentTab?.kind === "crm-company" ||
          (activeContentTab?.kind === "object" &&
            (activeContentTab.path === "company" || activeContentTab.path === "companies"))
          ? "companies" as const
          : activeContentTab?.kind === "campaigns"
            ? "campaigns" as const
          : activeContentTab?.kind === "crm-home"
            ? "home" as const
          : activeContentTab?.kind === "crm-leaderboard"
            ? "leaderboard" as const
          : activeContentTab?.kind === "crm-relay"
            ? "relay" as const
          : activeContentTab?.kind === "crm-inbox"
            ? "inbox" as const
            : activeContentTab?.kind === "crm-calendar"
              ? "calendar" as const
              : activeContentTab?.kind === "crm-demand"
                ? "demand" as const
              : (activeContentTab?.kind === "trades-preview" || activeContentTab?.kind === "trade-listing")
                ? "trades-preview" as const
                : null
    ),
    activePlatformTarget: activeContentTab?.kind === "platform-admin"
      ? activeContentTab.path.replace(/^~platform-admin\//, "") as "jules-stats" | "proposals" | "listings" | "accounts" | "buyer-reviews" | "messages" | "payout-reviews" | "transactions"
      : null,
    customCrmObjects,
    activeCrmObjectName: activeContentTab?.kind === "object" ? activeContentTab.path : null,
    onNavigateToCrmObject: (objectName: string) => (objectName === BULK_TRADES_PATH ? openBulkTrades() : handleNavigateToObject(objectName)),
    onNewChatSession: () => { showChat(); return hermesChats.enabled ? hermesChats.newChat() : openPermanentBlankChatTab(); },
    chatsLoading: !hermesChats.ready,
    chatsPanel: (
      !hermesChats.ready ? <ChatListSkeleton /> : hermesChats.enabled || hermesChats.error ? <WorkspaceHermesConversationList chats={hermesChats} snapshots={chatRuntimeSnapshots} visibleTabId={visibleMainChatTabId} onOpen={showChat} onDelete={handleDeleteSession} /> : <ChatSessionsSidebar
        embedded
        sessions={sessions}
        activeSessionId={activeSessionId}
        streamingSessionIds={streamingSessionIds}
        subagents={subagents}
        activeSubagentKey={activeSubagentKey}
        loading={sessionsLoading}
        gatewaySessions={gatewaySessions}
        activeGatewaySessionKey={activeGatewaySessionKey}
        onSelectSession={(sessionId) => {
          showChat();
          const session = sessions.find((entry) => entry.id === sessionId);
          openSessionChatTab(sessionId, session?.title);
        }}
        onNewSession={() => { showChat(); openPermanentBlankChatTab(); }}
        onSelectSubagent={(key) => { showChat(); handleSelectSubagent(key); }}
        onSelectGatewaySession={(sessionKey, sessionId) => {
          showChat();
          const gs = gatewaySessions.find((s) => s.sessionKey === sessionKey);
          openGatewayChatTab(sessionKey, sessionId, gs?.channel, gs?.title);
        }}
        onRenameSession={handleRenameSession}
        onDeleteSession={handleDeleteSession}
      />
    ),
  };

  // Shared props for the chat-panel header history dropdown.
  // Defined here so all open ChatPanel tabs see the same up-to-date data.
  const chatHistoryPanelProps = {
    historySessions: hermesChats.enabled ? (hermesChats.listing?.sessions ?? []).filter((row) => !automation(row)).map((row) => ({ id: row.key, title: row.title, createdAt: row.updatedAt, updatedAt: row.updatedAt, messageCount: 0, canDelete: row.access?.canDelete === true })) : sessions,
    historyStreamingSessionIds: streamingSessionIds,
    historySubagents: subagents,
    historyActiveSubagentKey: activeSubagentKey,
    historyLoading: sessionsLoading,
    historyGatewaySessions: gatewaySessions,
    historyActiveGatewaySessionKey: activeGatewaySessionKey,
    onSelectHistorySession: (sessionId: string) => {
      if (hermesChats.enabled) {
        const row = hermesChats.listing?.sessions.find((entry) => entry.key === sessionId);
        if (row) hermesChats.select(row);
        return;
      }
      const session = sessions.find((entry) => entry.id === sessionId);
      openSessionChatTab(sessionId, session?.title);
    },
    onNewChatSession: () => {
      if (hermesChats.enabled) hermesChats.newChat(); else openPermanentBlankChatTab();
    },
    onToggleTerminal: () => setTerminalOpen((open) => !open),
    terminalOpen,
    onSelectHistorySubagent: handleSelectSubagent,
    onSelectHistoryGatewaySession: (sessionKey: string, sessionId: string) => {
      const gs = gatewaySessions.find((s) => s.sessionKey === sessionKey);
      openGatewayChatTab(sessionKey, sessionId, gs?.channel, gs?.title);
    },
    onRenameHistorySession: handleRenameSession,
    onDeleteHistorySession: handleDeleteSession,
  };

  // Render-prop slots for `RightPanelContent`. These keep `ContentRenderer`
  // and `EntryDetailPanel` (with their large prop tornados) co-located here
  // while the layout component owns the file tree + tab strip + content area.
  const renderRightPanelEntryDetail = useCallback((entry: { objectName: string; entryId: string }) => (
    <EntryDetailPanel
      objectName={entry.objectName}
      entryId={entry.entryId}
      members={context?.members}
      tree={tree}
      searchFn={searchIndex}
      onClose={handleCloseEntry}
      onNavigateEntry={(objName, eid, relatedObjectId) => handleOpenEntry(objName, eid, relatedObjectId)}
      onNavigateObject={(objName) => {
        handleCloseEntry();
        handleNavigateToObject(objName);
      }}
      onRefresh={refreshCurrentObject}
      onNavigate={handleEditorNavigate}
    />
  ), [
    context?.members, tree, searchIndex, handleCloseEntry, handleOpenEntry,
    handleNavigateToObject, refreshCurrentObject, handleEditorNavigate,
  ]);

  const renderRightPanelContentBody = useCallback((c: ContentState, tab: ContentTab | null) => (
    <ContentRenderer
      content={c}
      workspaceExists={workspaceExists}
      expectedPath={workspaceRoot}
      tree={tree}
      activePath={activePath}
      browseDir={browseDir}
      treeLoading={treeLoading}
      members={context?.members}
      onNodeSelect={handleNodeSelect}
      onNavigateToObject={handleNavigateToObject}
      onRefreshObject={refreshCurrentObject}
      onRefreshTree={refreshTree}
      onNavigate={handleEditorNavigate}
      onOpenEntry={handleOpenEntry}
      onOpenMailDraft={(id, title) => { void handleFilePathClickFromChat(mailDraftPath(id), { title }); }}
      onOpenListing={openTradeListing}
      onOpenMailMessage={(id, title) => { void handleFilePathClickFromChat(mailMessagePath(id), { title }); }}
      onCloseTab={() => { if (!tab) return; dispatch({ type: "closeContent", id: tab.id }); /* A listing tab's back link returns to the Bulk Trades sheet, as it was left. */ if (tab.kind === "trade-listing") openTradesPreview(); }}
      onRenameTab={(title) => { if (tab) dispatch({ type: "renameContent", id: tab.id, title }); }}
      activeEntryId={undefined}
      searchFn={searchIndex}
      onSelectCronJob={handleSelectCronJob}
      onBackToCronDashboard={handleBackToCronDashboard}
      cronView={cronView}
      onCronViewChange={setCronView}
      cronCalMode={cronCalMode}
      onCronCalModeChange={setCronCalMode}
      cronDate={cronDate}
      onCronDateChange={setCronDate}
      cronRunFilter={cronRunFilter}
      onCronRunFilterChange={setCronRunFilter}
      cronRun={cronRun}
      onCronRunChange={setCronRun}
      onSendCommand={handleCronSendCommand}
      onMakeTabPermanent={promoteTabByPath}
      onTableSelectionContextChange={setTableSelectionContext}
      onProfileTabChange={handleProfileTabChange}
    />
  ), [
    workspaceExists, workspaceRoot, tree, activePath, browseDir, treeLoading,
    context?.members, handleNodeSelect, handleNavigateToObject,
    refreshCurrentObject, refreshTree, handleEditorNavigate, handleOpenEntry,
    searchIndex, handleSelectCronJob, handleBackToCronDashboard,
    cronView, cronCalMode, cronDate, cronRunFilter, cronRun,
    handleCronSendCommand, promoteTabByPath, setTableSelectionContext,
    handleProfileTabChange, openTradeListing,
  ]);

  const renderRightPanelPlaceholder = useCallback(() => (
    <p className="text-sm text-center px-6 max-w-xs" style={{ color: "var(--color-text-muted)" }}>
      Select a file or open a page from the sidebar
    </p>
  ), []);

  return (
    // eslint-disable-next-line jsx-a11y/click-events-have-key-events, jsx-a11y/no-static-element-interactions
    <div
      ref={layoutRef}
      className={`${responsiveStyles.shell} relative flex h-screen`}
      style={{ background: "var(--color-main-bg)" }}
      onClick={handleContainerClick}
    >
      {/* ── Left sidebar ── */}
      {isMobile ? (
        sidebarOpen && (
          <WorkspaceSidebar
            {...sidebarCommonProps}
            tree={enhancedTree}
            onSelect={(node) => { setNarrowPane("chat"); handleNodeSelect(node); }}
            onRefresh={refreshTree}
            parentDir={effectiveParentDir}
            onNavigateUp={handleNavigateUp}
            onGoHome={handleGoHome}
            onExternalDrop={handleSidebarExternalDrop}
            showHidden={showHidden}
            onToggleHidden={() => setShowHidden((v) => !v)}
            onNavigate={(target) => { if (target === "trades-preview") openTradesPreview(); else handleNavigate(target); }}
            mobile
            onClose={showChat}
          />
        )
      ) : (
        <div
          aria-hidden={isNarrow && narrowContentOpen}
          inert={isNarrow && narrowContentOpen ? true : undefined}
          className={`${responsiveStyles.desktopSidebar} sidebar-animate flex shrink-0 flex-col relative z-10 overflow-hidden`}
          style={{
            width: leftSidebarCollapsed ? 0 : leftSidebarWidth,
            minWidth: leftSidebarCollapsed ? 0 : leftSidebarWidth,
            transition: "width 200ms ease, min-width 200ms ease",
          }}
        >
          <div className="flex flex-col h-full relative" style={{ width: leftSidebarWidth, minWidth: leftSidebarWidth }}>
            <ResizeHandle
              mode="left"
              containerRef={layoutRef}
              min={LEFT_SIDEBAR_MIN}
              max={LEFT_SIDEBAR_MAX}
              onResize={handleLeftSidebarResize}
            />
            <WorkspaceSidebar
              {...sidebarCommonProps}
              tree={enhancedTree}
              onSelect={handleNodeSelect}
              onRefresh={refreshTree}
              parentDir={effectiveParentDir}
              onNavigateUp={handleNavigateUp}
              onGoHome={handleGoHome}
              onExternalDrop={handleSidebarExternalDrop}
              showHidden={showHidden}
              onToggleHidden={() => setShowHidden((v) => !v)}
              width={leftSidebarWidth}
              compact={isLeftSidebarCompact}
              onToggleCompact={toggleLeftSidebarCompact}
              onCollapse={() => setLeftSidebarCollapsed(true)}
              onNavigate={(target) => { if (target === "trades-preview") openTradesPreview(); else handleNavigate(target); }}
            />
          </div>
        </div>
      )}




      {/* ── Center: chat panel ── */}
      <main
        className={`${isNarrow ? (chatHidden ? "hidden" : "flex-1 flex") : `${chatPanelCollapsed ? "flex-none" : "flex-1"} flex`} flex-col overflow-hidden relative`}
        style={{
          width: chatHidden ? 0 : undefined,
          minWidth: chatHidden ? 0 : isMobile ? 0 : CHAT_RAIL_WIDTH,
          background: "var(--color-main-bg)",
          transition: "width 200ms ease, min-width 200ms ease",
        }}
        aria-hidden={chatHidden}
        inert={chatHidden ? true : undefined}
      >

        {chatAsRail && (
          <div className="absolute inset-0 z-20 flex flex-col items-center gap-2 py-3" style={{ background: "var(--color-main-bg)" }} data-testid="chat-rail">
            {leftSidebarCollapsed && (
              <button type="button" onClick={() => setLeftSidebarCollapsed(false)} className="p-1.5 rounded-md cursor-pointer hover:bg-[var(--color-surface-hover)]" style={{ color: "var(--color-text-muted)" }} title="Show sidebar (⌘B)" aria-label="Show sidebar">
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><rect width="18" height="18" x="3" y="3" rx="2" /><path d="M9 3v18" /></svg>
              </button>
            )}
            <button type="button" onClick={widenChat} className="flex flex-1 w-full flex-col items-center gap-2 rounded-md py-2 cursor-pointer hover:bg-[var(--color-surface-hover)]" style={{ color: "var(--color-text-muted)" }} title="Widen the chat (or drag the edge)" aria-label="Widen the chat">
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" /></svg>
              <span className="text-xs font-medium" style={{ writingMode: "vertical-rl" }}>Chat</span>
            </button>
          </div>
        )}
        {/* Chat panel stack — always visible, never replaced by content */}
        <div className="flex-1 flex min-h-0 min-w-0 flex-col overflow-hidden" style={{ background: "var(--color-main-bg)" }} inert={chatAsRail ? true : undefined}>
          {/* The real composer stays mounted while only its transcript loads. */}
          {hermesChats.enabled && <HermesNewChatDialog chats={hermesChats} />}
          {mainChatTabs.map((tab) => {
            let nativeKey: string | undefined;
            if (hermesChats.enabled) {
              try { if (tab.sessionId) { parseConversationKey(tab.sessionId); nativeKey = tab.sessionId; } } catch { /* Legacy tabs are not native Hermes sessions. */ }
              // Preserve the draft editor while native identity is unresolved.
            }
            const groupRow = nativeKey ? hermesChats.listing?.sessions.find((row) => row.key === nativeKey && row.kind === "group") : undefined;
            const nativeRow = nativeKey ? hermesChats.listing?.sessions.find((row) => row.key === nativeKey) ?? (hermesChats.selected?.key === nativeKey ? hermesChats.selected : undefined) : undefined;
            const isGateway = tab.variant === "gateway";
            const subagent = !isGateway && tab.sessionKey
              ? subagents.find((entry) => entry.childSessionKey === tab.sessionKey)
              : null;
            // Backend identification must not replace or hide the editable draft.
            const isVisible = tab.id === visibleMainChatTabId;
            const showLeftToggle = !isNarrow && leftSidebarCollapsed;
            const showRightToggle = !isNarrow && rightPanelCollapsed;
            const headerLeftSlot = isNarrow ? (
              <button
                type="button"
                onClick={() => isMobile ? setNarrowPane("sidebar") : setLeftSidebarCollapsed(collapsed => !collapsed)}
                aria-label={isMobile || leftSidebarCollapsed ? "Open sidebar" : "Close sidebar"}
                aria-expanded={isMobile ? sidebarOpen : !leftSidebarCollapsed}
                aria-controls="workspace-sidebar"
                className="min-h-11 min-w-11 rounded-md focus-visible:outline-2"
                style={{ color: "var(--color-text-muted)" }}
                title={isMobile || leftSidebarCollapsed ? "Open sidebar" : "Close sidebar"}
              >
                <svg aria-hidden="true" className="mx-auto" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                  <rect width="18" height="18" x="3" y="3" rx="2" /><path d="M9 3v18" />
                </svg>
              </button>
            ) : showLeftToggle ? (
              <button
                type="button"
                onClick={() => setLeftSidebarCollapsed(false)}
                className="p-1.5 rounded-md transition-colors cursor-pointer"
                style={{ color: "var(--color-text-muted)" }}
                title="Show sidebar (⌘B)"
                onMouseEnter={(e) => { (e.currentTarget as HTMLElement).style.background = "var(--color-surface-hover)"; }}
                onMouseLeave={(e) => { (e.currentTarget as HTMLElement).style.background = "transparent"; }}
              >
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                  <rect width="18" height="18" x="3" y="3" rx="2" />
                  <path d="M9 3v18" />
                </svg>
              </button>
            ) : undefined;
            const headerRightSlot = isNarrow ? (
              <div className="flex shrink-0 items-center">
                <button type="button" onClick={showContent} aria-label="Open files & content" title="Open files & content" className="min-h-11 min-w-11 rounded-md focus-visible:outline-2" style={{ color: "var(--color-text-muted)" }}>
                  <svg aria-hidden="true" className="mx-auto" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z" /></svg>
                </button>

              </div>
            ) : (
              <div className="flex items-center gap-0.5">
                {showRightToggle && (
                  <button
                    type="button"
                    onClick={() => { showContent(); setRightPanelCollapsed(false); }}
                    className="p-1.5 rounded-md transition-colors cursor-pointer"
                    style={{ color: "var(--color-text-muted)" }}
                    title="Show right panel (⌘⇧B)"
                    onMouseEnter={(e) => { (e.currentTarget as HTMLElement).style.background = "var(--color-surface-hover)"; }}
                    onMouseLeave={(e) => { (e.currentTarget as HTMLElement).style.background = "transparent"; }}
                  >
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                      <rect width="18" height="18" x="3" y="3" rx="2" />
                      <path d="M15 3v18" />
                    </svg>
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => {
                    showContent();
                    setChatPanelCollapsed(true);
                    setFileTreeCollapsed(true);
                    setRightPanelCollapsed(false);
                  }}
                  className="p-1.5 rounded-md transition-colors cursor-pointer"
                  style={{ color: "var(--color-text-muted)" }}
                  title="Hide chat"
                  aria-label="Hide chat"
                  onMouseEnter={(e) => { (e.currentTarget as HTMLElement).style.background = "var(--color-surface-hover)"; }}
                  onMouseLeave={(e) => { (e.currentTarget as HTMLElement).style.background = "transparent"; }}
                >
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M18 6 6 18" />
                    <path d="m6 6 12 12" />
                  </svg>
                </button>
              </div>
            );
            return (
              <div
                key={tab.id}
                className={isVisible ? "flex-1 flex min-h-0 min-w-0 flex-col overflow-hidden" : "hidden"}
                aria-hidden={!isVisible}
                inert={!isVisible ? true : undefined}
              >
                <ChatPanel
                  initializing={chatPaneLoading || (!hermesChats.listing && !!hermesChats.error)}
                  conversationUnselected={hermesChats.enabled && !nativeKey}
                  onChooseConversation={hermesChats.newChat}
                  onDraftChange={hasContent => { if (hasContent) dirtyChatDrafts.current.add(tab.id); else dirtyChatDrafts.current.delete(tab.id); }}
                  nativeConversationKey={nativeKey}
                  headerBadge={groupRow ? <GroupBadge row={groupRow} /> : undefined}
                  ref={(handle) => setMainChatPanelRef(tab.id, handle)}
                  sessionTitle={conversationTitle(nativeRow, hermesChats.listing?.sessions ?? [], hermesChats.listing?.userId, { profile: nativeKey ? parseConversationKey(nativeKey).profile : undefined, title: tab.title })}
                  initialSessionId={isGateway ? undefined : (tab.sessionKey ? undefined : tab.sessionId ?? undefined)}
                  onActiveSessionChange={isGateway || tab.sessionKey ? undefined : (id) => handleChatTabSessionChange(tab.id, id)}
                  onSessionsChange={nativeKey ? () => void hermesChats.reload() : isGateway ? undefined : refreshSessions}
                  onConversationActivity={() => promoteTabById(tab.id)}
                  onSubagentClick={handleSubagentClickFromChat}
                  onFilePathClick={handleFilePathClickFromChat}
                  onDeleteSession={isGateway || tab.sessionKey ? undefined : handleDeleteSession}
                  onRenameSession={isGateway || tab.sessionKey ? undefined : handleRenameSession}
                  compact={isMobile}
                  sessionKey={isGateway ? undefined : (tab.sessionKey ?? undefined)}
                  subagentTask={subagent?.task}
                  subagentLabel={subagent?.label}
                  onBack={tab.sessionKey && !isGateway ? handleBackFromSubagent : undefined}
                  hideHeaderActions={false}
                  headerLeftSlot={headerLeftSlot}
                  headerRightSlot={headerRightSlot}
                  onRuntimeStateChange={(runtime) => handleChatRuntimeStateChange(tab.id, runtime)}
                  onOpenCloudSettings={() => handleNavigate("cloud")}
                  gatewaySessionKey={isGateway ? tab.sessionKey : undefined}
                  gatewaySessionId={isGateway ? tab.sessionId : undefined}
                  gatewayChannel={isGateway ? tab.channel : undefined}
                  visible={isVisible}
                  nativeTransport={hermesChats.listing?.transport}
                  nativeAccess={nativeRow?.access}
                  onAccessRevoked={handleAccessRevoked}
                  onBranched={(conversation) => { hermesChats.select(conversation); void hermesChats.reload(); }}
                  searchFn={searchIndex}
                  fileContext={isVisible ? fileContext : undefined}
                  onFileChanged={handleFileChanged}
                  {...chatHistoryPanelProps}
                />
              </div>
            );
          })}
        </div>

        {terminalOpen && (
          <TerminalDrawer
            onClose={() => setTerminalOpen(false)}
            cwd={openclawDir ?? workspaceRoot ?? undefined}
          />
        )}
      </main>

      {/* ── Right panel ── */}
      {(
        <aside
          aria-label="Files and content"
          data-open={narrowContentOpen}
          aria-hidden={isNarrow ? !narrowContentOpen : rightPanelCollapsed}
          inert={(isNarrow ? !narrowContentOpen : rightPanelCollapsed) ? true : undefined}
          className={`${responsiveStyles.contentPane} ${isNarrow ? `${narrowContentOpen ? "flex" : "hidden"} fixed inset-0 z-50 min-h-0 flex-col overflow-hidden` : `sidebar-animate right-panel-animate flex-shrink-0 min-h-0 flex flex-col relative border-l overflow-hidden`}${isNarrow && narrowContentOpen ? " right-panel-enter-mobile" : ""}`}
          style={{
            width: isNarrow ? "100%" : effectiveRightPanelWidth,
            minWidth: isNarrow ? 0 : effectiveRightPanelWidth,
            borderColor: !isNarrow && rightPanelCollapsed ? "transparent" : "var(--color-border)",
            background: "var(--color-bg)",
            boxShadow: !isNarrow && !rightPanelCollapsed ? "-8px 0 24px -16px rgba(0,0,0,0.18)" : "none",
            transition: isNarrow ? undefined : "width 320ms cubic-bezier(0.22, 1, 0.36, 1), min-width 320ms cubic-bezier(0.22, 1, 0.36, 1), border-color 200ms ease, box-shadow 320ms ease",
          }}
        >

          <div className="flex flex-1 min-h-0 flex-col relative overflow-hidden" style={{ width: isNarrow ? "100%" : renderedRightPanelWidth, minWidth: isNarrow ? 0 : renderedRightPanelWidth, opacity: !isNarrow && rightPanelCollapsed ? 0 : 1, transform: !isNarrow && rightPanelCollapsed ? "translateX(32px)" : "translateX(0)", transition: isNarrow ? undefined : "opacity 260ms ease, transform 320ms cubic-bezier(0.22, 1, 0.36, 1)", transitionDelay: !isNarrow && !rightPanelCollapsed ? "60ms" : "0ms" }}>
            {!isNarrow && <ResizeHandle
              mode="right"
              containerRef={layoutRef}
              min={RIGHT_PANEL_MIN}
              max={availableRightPanelMaxWidth}
              onResize={setRightPanelWidth}
            />}
            <RightPanel>
              <RightPanelContent
                key={workspaceRoot ?? "workspace"}
                subscribeChanges={subscribeChanges}
                tabsState={tabsState}
                activeContentTab={activeContentTab}
                narrow={isNarrow}
                chatPanelCollapsed={!isNarrow && chatPanelCollapsed}
                fileTreeCollapsed={fileTreeCollapsed}
                enhancedTree={enhancedTree}
                effectiveParentDir={effectiveParentDir}
                browseDir={browseDir}
                workspaceRoot={workspaceRoot}
                fileSearchFn={searchIndex}
                entryModal={entryModal}
                onCloseEntryDetail={handleCloseEntry}
                tree={tree}
                cronJobs={cronJobs}
                onTreeNodeSelect={handleNodeSelect}
                onTreeRefresh={refreshTree}
                onTreeNavigateUp={handleNavigateUp}
                onTreeExternalDrop={handleSidebarExternalDrop}
                onTreeFileSearchSelect={handleFileSearchSelect}
                onTreeGoHome={handleGoHome}
                onShowChat={showChat}
                onSetFileTreeCollapsed={setFileTreeCollapsed}
                onSetRightPanelCollapsed={isNarrow ? () => setNarrowPane("chat") : setRightPanelCollapsed}
                onActivateContent={handleContentTabActivate}
                onCloseContent={handleContentTabClose}
                onCloseOtherContent={handleTabCloseOthers}
                onCloseContentToRight={handleTabCloseToRight}
                onCloseAllContent={handleTabCloseAll}
                onDuckDBMissing={handleDuckDBMissing}
                onRefreshActiveChange={handleRefreshActiveChange}
                renderContent={renderRightPanelContentBody}
                renderEntryDetail={renderRightPanelEntryDetail}
                renderPlaceholder={renderRightPanelPlaceholder}
              />
            </RightPanel>
          </div>
        </aside>
      )}

    </div>
  );
}

// NOTE: legacy ChatSidebarPreview helpers were removed in v3 three-column refactor.
// Non-chat content is rendered by ContentRenderer inside the right panel now.

// --- Content Renderer ---

function ContentRenderer({
  content,
  workspaceExists,
  expectedPath,
  tree,
  activePath,
  browseDir,
  treeLoading,
  members,
  onNodeSelect,
  onNavigateToObject,
  onRefreshObject,
  onRefreshTree,
  onNavigate,
  onOpenEntry,
  onOpenMailDraft,
  onOpenListing,
  onOpenMailMessage,
  onCloseTab,
  onRenameTab,
  activeEntryId,
  searchFn,
  onSelectCronJob,
  onBackToCronDashboard,
  cronView,
  onCronViewChange,
  cronCalMode,
  onCronCalModeChange,
  cronDate,
  onCronDateChange,
  cronRunFilter,
  onCronRunFilterChange,
  cronRun,
  onCronRunChange,
  onSendCommand,
  onMakeTabPermanent,
  onTableSelectionContextChange,
  onProfileTabChange,
}: {
  content: ContentState;
  workspaceExists: boolean;
  expectedPath?: string | null;
  tree: TreeNode[];
  activePath: string | null;
  browseDir?: string | null;
  treeLoading?: boolean;
  members?: Array<{ id: string; name: string; email: string; role: string }>;
  onNodeSelect: (node: TreeNode) => void;
  onNavigateToObject: (objectName: string) => void;
  onRefreshObject: () => void;
  onRefreshTree: () => void;
  onNavigate: (href: string) => void;
  onOpenEntry: (
    objectName: string,
    entryId: string,
    relatedObjectId?: string,
  ) => void;
  onOpenMailDraft?: (id: string, title: string) => void;
  /** Opens a Bulk Trades listing in its own tab. */
  onOpenListing: (id: string, title?: string) => void;
  onOpenMailMessage?: (id: string, title?: string) => void;
  onCloseTab: () => void;
  onRenameTab: (title: string) => void;
  activeEntryId?: string;
  searchFn: (query: string, limit?: number) => import("@/lib/search-index").SearchIndexItem[];
  onSelectCronJob: (jobId: string) => void;
  onBackToCronDashboard: () => void;
  cronView: import("@/lib/workspace-links").CronDashboardView;
  onCronViewChange: (view: import("@/lib/workspace-links").CronDashboardView) => void;
  cronCalMode: import("@/lib/object-filters").CalendarMode;
  onCronCalModeChange: (mode: import("@/lib/object-filters").CalendarMode) => void;
  cronDate: string | null;
  onCronDateChange: (date: string | null) => void;
  cronRunFilter: import("@/lib/workspace-links").CronRunStatusFilter;
  onCronRunFilterChange: (filter: import("@/lib/workspace-links").CronRunStatusFilter) => void;
  cronRun: number | null;
  onCronRunChange: (run: number | null) => void;
  onSendCommand: (message: string) => void;
  onMakeTabPermanent: (path: string) => void;
  onTableSelectionContextChange: (selection: TableSelectionContext | null) => void;
  onProfileTabChange: (profileTab: string) => void;
}) {
  switch (content.kind) {
    case "loading":
      return (
        <div className="flex items-center justify-center h-full">
          <UnicodeSpinner name="braille" className="text-2xl" style={{ color: "var(--color-text-muted)" }} />
        </div>
      );

    case "campaigns":
      return (
        <InboxView
          key={`mail-campaign:${content.campaignId ?? "list"}`}
          initialView="campaigns"
          initialCampaignId={content.campaignId}
          onOpenPerson={(id) => onOpenEntry("people", id)}
        />
      );

    case "object":
      if (content.data.object.name === "bulk_trade") {
        // Retired: the shell redirects to Trades Preview; this only shows for a moment.
        return <TradesPreviewView onOpenEntry={onOpenEntry} />;
      }
      if (content.data.object.name === "dismantler") {
        return <DismantlersView />;
      }
      if (content.data.object.name === "marketplace_pulse") {
        return <MarketplacePulseView onOpenPerson={(id) => onOpenEntry("people", id)} />;
      }
      return (
        <ObjectView
          key={content.data.object.name}
          data={content.data}
          members={members}
          onNavigateToObject={onNavigateToObject}
          onRefreshObject={onRefreshObject}
          onRefreshTree={onRefreshTree}
          onOpenEntry={onOpenEntry}
          activeEntryId={activeEntryId}
          onSelectionContextChange={onTableSelectionContextChange}
        />
      );

    case "document":
      return (
        <DocumentView
          content={content.data.content}
          title={content.title}
          filePath={activePath ?? undefined}
          tree={tree}
          onSave={onRefreshTree}
          onNavigate={onNavigate}
          searchFn={searchFn}
          onDirty={activePath ? () => onMakeTabPermanent(activePath) : undefined}
        />
      );

    case "file":
      return (
        <FileViewer
          content={content.data.content}
          filename={content.filename}
          type={content.data.type === "yaml" ? "yaml" : "text"}
        />
      );

    case "code":
      return (
        <MonacoCodeEditor
          content={content.data.content}
          filename={content.filename}
          filePath={content.filePath}
          onDirty={content.filePath ? () => onMakeTabPermanent(content.filePath) : undefined}
        />
      );

    case "media":
      return (
        <MediaViewer
          url={content.url}
          filename={content.filename}
          mediaType={content.mediaType}
          filePath={content.filePath}
        />
      );

    case "spreadsheet":
      return (
        <SpreadsheetEditor
          url={content.url}
          filename={content.filename}
          filePath={content.filePath}
          onDirty={() => onMakeTabPermanent(content.filePath)}
        />
      );

    case "html":
      return (
        <HtmlViewer
          rawUrl={content.rawUrl}
          contentUrl={content.contentUrl}
          filename={content.filename}
        />
      );

    case "app":
      return (
        <AppViewer
          appPath={content.appPath}
          manifest={content.manifest}
        />
      );

    case "database":
      return (
        <DatabaseViewer
          dbPath={content.dbPath}
          filename={content.filename}
        />
      );

    case "report":
      return (
        <ReportViewer
          reportPath={content.reportPath}
        />
      );

    case "directory": {
      // In browse mode the top-level tree is the live listing of browseDir
      // (same data source as the sidebar). Use it directly instead of the
      // possibly-stale node.children stored in content state.
      const isBrowseLive = browseDir != null && activePath === browseDir;
      if (isBrowseLive && treeLoading) {
        return (
          <div className="flex items-center justify-center h-full">
            <UnicodeSpinner name="braille" className="text-2xl" style={{ color: "var(--color-text-muted)" }} />
          </div>
        );
      }
      const directoryNode = isBrowseLive
        ? { ...content.node, children: tree }
        : content.node;
      return (
        <DirectoryListing
          node={directoryNode}
          onNodeSelect={onNodeSelect}
        />
      );
    }

    case "cron-dashboard":
      return (
        <CronDashboard
          onSelectJob={onSelectCronJob}
          onSendCommand={onSendCommand}
          activeView={cronView}
          onViewChange={onCronViewChange}
          calendarMode={cronCalMode}
          onCalendarModeChange={onCronCalModeChange}
          calendarDate={cronDate}
          onCalendarDateChange={onCronDateChange}
        />
      );

    case "skill-store":
      return (
        <div className="h-full overflow-y-auto">
          <div className="mx-auto max-w-5xl p-6">
            <SkillStorePanel />
          </div>
        </div>
      );

    case "cloud":
      return (
        <div className="h-full overflow-y-auto">
          <div className="mx-auto max-w-5xl p-6">
            <div className="mb-6">
              <h1 className="font-instrument text-3xl tracking-tight" style={{ color: "var(--color-text)" }}>Cloud</h1>
              <p className="mt-1 text-sm" style={{ color: "var(--color-text-muted)" }}>Manage your ReBattery Cloud connection and model settings.</p>
            </div>
            <CloudSettingsPanel />
          </div>
        </div>
      );

    case "platform-admin":
      return (
        <iframe
          className="h-full w-full border-0 bg-background"
          src={`/platform-admin/${content.section}`}
          title={inferContentTabTitle(`~platform-admin/${content.section}`)}
        />
      );

    case "cron-job":
      return (
        <CronJobDetail
          job={content.job}
          onBack={onBackToCronDashboard}
          onSendCommand={onSendCommand}
          runFilter={cronRunFilter}
          onRunFilterChange={onCronRunFilterChange}
          expandedRunTs={cronRun}
          onExpandedRunChange={onCronRunChange}
        />
      );

    case "cron-session":
      return (
        <CronSessionView
          job={content.job}
          run={content.run}
          sessionId={content.sessionId}
          onBack={() => onBackToCronDashboard()}
          onBackToJob={() => onSelectCronJob(content.jobId)}
        />
      );

    case "duckdb-missing":
      return <DuckDBMissing />;

    case "richDocument":
      return (
        <RichDocumentEditor
          mode={content.mode}
          initialHtml={content.html}
          filePath={content.filePath}
          onSave={onRefreshTree}
          onDirty={() => onMakeTabPermanent(content.filePath)}
        />
      );

    case "crm-home":
      return <HomeView />;

    case "crm-relay":
      return <RelayView onOpenListing={onOpenListing} onOpenMailMessage={onOpenMailMessage} onOpenCompany={(id) => onOpenEntry("company", id)} />;
    case "crm-leaderboard":
      return <LeaderboardView onOpenPerson={(id) => onOpenEntry("people", id)} />;

    case "crm-inbox":
      return <InboxView key="mail-conversations" onOpenPerson={(id) => onOpenEntry("people", id)} onOpenDraft={onOpenMailDraft} />;

    case "crm-demand":
      return <DemandView />;

    case "trades-preview":
      return <TradesPreviewView onOpenEntry={onOpenEntry} onOpenListing={onOpenListing} />;

    case "trade-listing":
      return <TradeListingTab listingId={content.listingId} onOpenListing={onOpenListing} onClose={onCloseTab} onTitle={onRenameTab} />;

    case "mail-draft":
      return <MailDraftView key={content.draftId} draftId={content.draftId} onDeleted={onCloseTab} />;

    case "mail-message":
      return <MailMessageView key={content.messageId} messageId={content.messageId} />;

    case "crm-calendar":
      return (
        <CalendarView
          onOpenPerson={(id) => onOpenEntry("people", id)}
          onOpenCompany={(id) => onOpenEntry("company", id)}
        />
      );

    case "crm-person":
      return (
        <PersonProfile
          personId={content.entryId}
          activeTab={content.profileTab}
          onOpenPerson={(id) => onOpenEntry("people", id)}
          onOpenCompany={(id) => onOpenEntry("company", id)}
          onBackToList={() => onNavigateToObject("people")}
          onTabChange={onProfileTabChange}
        />
      );

    case "crm-company":
      return (
        <CompanyProfile
          companyId={content.entryId}
          activeTab={content.profileTab}
          onOpenPerson={(id) => onOpenEntry("people", id)}
          onOpenCompany={(id) => onOpenEntry("company", id)}
          onBackToList={() => onNavigateToObject("company")}
          onTabChange={onProfileTabChange}
        />
      );

    case "none":
    default:
      if (tree.length === 0) {
        return <EmptyState workspaceExists={workspaceExists} expectedPath={expectedPath} />;
      }
      // Home is the CRM landing page whenever nothing is open.
      return <HomeView />;
  }
}

// --- Object View (header + display field selector + table/kanban) ---

function ObjectView({
  data,
  members,
  onNavigateToObject,
  onRefreshObject,
  onRefreshTree,
  onOpenEntry,
  activeEntryId,
  onSelectionContextChange,
}: {
  data: ObjectData;
  members?: Array<{ id: string; name: string; email: string; role: string }>;
  onNavigateToObject: (objectName: string) => void;
  onRefreshObject: () => void;
  onRefreshTree?: () => void;
  onOpenEntry?: (
    objectName: string,
    entryId: string,
    relatedObjectId?: string,
  ) => void;
  activeEntryId?: string;
  onSelectionContextChange?: (selection: TableSelectionContext | null) => void;
}) {
  const searchParams = useSearchParams();
  const router = useRouter();

  const safeEntryId = (e: Record<string, unknown>) => {
    const candidate = e.entry_id ?? e.id;
    if (typeof candidate === "string") {return candidate;}
    if (typeof candidate === "number" || typeof candidate === "boolean" || typeof candidate === "bigint") {
      return String(candidate);
    }
    return "";
  };
  const [updatingDisplayField, setUpdatingDisplayField] = useState(false);

  // Resolve the initial view state for this table.
  //
  // View state (search/filters/sort/view/viewType/cols/page) lives in the
  // URL as the source of truth. ObjectView is keyed by `data.object.name`
  // upstream, so this useMemo runs once per table (a new mount on every
  // table switch). That means switching tables A → B does NOT carry A's
  // view state to B: the new ObjectView mount reads the URL fresh, and the
  // shell URL effect drops view params on path change so the URL itself
  // does not leak A's filter into the B query string.
  const initialState = useMemo(() => {
    const url = parseUrlState(searchParams);
    return {
      view: url.view ?? undefined,
      viewType: url.viewType ?? undefined,
      filters: url.filters ?? undefined,
      search: url.search ?? undefined,
      sort: url.sort ?? undefined,
      page: url.page ?? undefined,
      pageSize: url.pageSize ?? undefined,
      cols: url.cols ?? undefined,
    };
  // Initial state — frozen at mount, deliberately ignores prop/url changes.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data.object.name]);

  // --- View type state ---
  const [currentViewType, setCurrentViewType] = useState<ViewType>(
    () => initialState.viewType ?? resolveViewType(undefined, undefined, data.object.default_view),
  );
  const [viewSettings, setViewSettings] = useState<ViewTypeSettings>(
    () => data.viewSettings ?? {},
  );

  // --- Filter state ---
  const [filters, setFilters] = useState<FilterGroup>(() => initialState.filters ?? emptyFilterGroup());
  const [savedViews, setSavedViews] = useState<SavedView[]>(data.savedViews ?? []);
  const [activeViewName, setActiveViewName] = useState<string | undefined>(initialState.view ?? data.activeView);

  // --- Server-side pagination state ---
  const [serverPage, setServerPage] = useState(initialState.page ?? data.page ?? 1);
  const [serverPageSize, setServerPageSize] = useState(initialState.pageSize ?? data.pageSize ?? 100);
  const [totalCount, setTotalCount] = useState(data.totalCount ?? data.entries.length);
  const [entries, setEntries] = useState(data.entries);
  const [serverSearch, setServerSearch] = useState(initialState.search ?? "");
  const [sortRules, _setSortRules] = useState<SortRule[] | undefined>(initialState.sort ?? undefined);
  const searchTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const hasActiveServerQuery =
    filters.rules.length > 0 ||
    ((sortRules?.length ?? 0) > 0) ||
    serverSearch.trim().length > 0;

  // Column visibility: maps field IDs to boolean (false = hidden)
  const [viewColumns, setViewColumns] = useState<string[] | undefined>(initialState.cols ?? undefined);
  // Track which field IDs we've already seen for this object so newly-arriving
  // fields (created via the Add Column popover, AI yaml edits, etc.) get
  // auto-added to `viewColumns` instead of defaulting to hidden under an
  // active visibility whitelist. See `mergeNewlySeenColumns` for the rule.
  const seenFieldIdsRef = useRef<Set<string> | null>(null);
  useEffect(() => {
    const result = mergeNewlySeenColumns(viewColumns, seenFieldIdsRef.current, data.fields);
    seenFieldIdsRef.current = result.nextSeen;
    if (result.nextViewColumns !== viewColumns) {
      setViewColumns(result.nextViewColumns);
    }
  }, [data.fields, viewColumns]);
  // Column widths: maps field name to pixel width (persisted in view_settings / saved views)
  const [columnWidths, setColumnWidths] = useState<Record<string, number> | undefined>(
    () => data.viewSettings?.column_widths,
  );

  // --- Unified toolbar state (lifted up so the controls live above the view) ---
  const [globalFilter, setGlobalFilter] = useState<string>(initialState.search ?? "");
  const [stickyFirstColumn, setStickyFirstColumn] = useState(true);
  const [showAddModal, setShowAddModal] = useState(false);

  // Persist this table's view state to the URL. Skip the first run so we
  // don't immediately re-push the URL with the values we just hydrated.
  //
  // The URL is the source of truth for view state. We rewrite ONLY the
  // view-state slots and merge them with whatever non-view-state params
  // are already on the URL (path, entry, terminal, …). The shell URL
  // effect protects against bleed across tables by dropping these params
  // on path change.
  const objectViewMounted = useRef(false);
  useEffect(() => {
    if (!objectViewMounted.current) {
      objectViewMounted.current = true;
      return;
    }

    const defaultVt = resolveViewType(undefined, undefined, data.object.default_view);
    const currentParams = new URLSearchParams(window.location.search);

    const setOrDelete = (key: string, value: string | null) => {
      if (value == null || value === "") {
        currentParams.delete(key);
      } else {
        currentParams.set(key, value);
      }
    };

    setOrDelete("viewType", currentViewType !== defaultVt ? currentViewType : null);
    setOrDelete(
      "view",
      activeViewName && activeViewName !== data.activeView ? activeViewName : null,
    );
    setOrDelete(
      "filters",
      filters.rules.length > 0 ? btoa(JSON.stringify(filters)) : null,
    );
    setOrDelete("search", serverSearch || null);
    setOrDelete(
      "sort",
      sortRules && sortRules.length > 0 ? btoa(JSON.stringify(sortRules)) : null,
    );
    setOrDelete("page", serverPage > 1 ? String(serverPage) : null);
    setOrDelete("pageSize", serverPageSize !== 100 ? String(serverPageSize) : null);
    setOrDelete(
      "cols",
      viewColumns && viewColumns.length > 0 ? viewColumns.join(",") : null,
    );

    const nextQs = currentParams.toString();
    const liveQs = window.location.search.replace(/^\?/, "");
    if (nextQs !== liveQs) {
      router.replace(nextQs ? `/?${nextQs}` : "/", { scroll: false });
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentViewType, activeViewName, filters, serverSearch, sortRules, serverPage, serverPageSize, viewColumns]);

  // Convert field-name-based columns list to TanStack VisibilityState keyed by field ID.
  // On People/Companies we also force-hide the noisy system-table reverse
  // columns (email_thread, email_message, calendar_event, interaction) even
  // when the user has no saved view, so the table starts clean.
  const columnVisibility = useMemo(() => {
    const vis: Record<string, boolean> = {};
    if (viewColumns && viewColumns.length > 0) {
      for (const field of data.fields) {
        vis[field.id] = viewColumns.includes(field.name);
      }
      vis["created_at"] = viewColumns.includes("created_at");
      vis["updated_at"] = viewColumns.includes("updated_at");
    }
    if (
      HIDE_NOISY_REVERSE_FOR_OBJECT_NAMES.has(data.object.name) &&
      data.reverseRelations
    ) {
      for (const rr of data.reverseRelations) {
        if (NOISY_CRM_REVERSE_SOURCES.has(rr.sourceObjectName)) {
          vis[`rev_${rr.sourceObjectName}_${rr.fieldName}`] = false;
        }
      }
    }
    return Object.keys(vis).length === 0 ? undefined : vis;
  }, [viewColumns, data.fields, data.reverseRelations, data.object.name]);

  // Callback for column visibility changes from the DataTable.
  // Converts TanStack VisibilityState (field IDs) back to field-name-based viewColumns.
  const handleColumnVisibilityChanged = useCallback((vis: Record<string, boolean>) => {
    const visibleNames: string[] = [];
    for (const field of data.fields) {
      if (vis[field.id] !== false) visibleNames.push(field.name);
    }
    if (vis["created_at"] !== false) visibleNames.push("created_at");
    if (vis["updated_at"] !== false) visibleNames.push("updated_at");
    setViewColumns(visibleNames.length > 0 ? visibleNames : undefined);
  }, [data.fields]);

  // Column sizing: convert field-name-based widths to TanStack ColumnSizingState (keyed by field ID)
  const columnSizing = useMemo(() => {
    if (!columnWidths) return undefined;
    const sizing: Record<string, number> = {};
    for (const field of data.fields) {
      if (columnWidths[field.name] != null) sizing[field.id] = columnWidths[field.name];
    }
    if (columnWidths["created_at"] != null) sizing["created_at"] = columnWidths["created_at"];
    if (columnWidths["updated_at"] != null) sizing["updated_at"] = columnWidths["updated_at"];
    return Object.keys(sizing).length > 0 ? sizing : undefined;
  }, [columnWidths, data.fields]);

  // Callback for column sizing changes — converts back to field-name-based and persists
  const handleColumnSizingChanged = useCallback((sizing: Record<string, number>) => {
    const widths: Record<string, number> = {};
    for (const field of data.fields) {
      if (sizing[field.id] != null) widths[field.name] = Math.round(sizing[field.id]);
    }
    if (sizing["created_at"] != null) widths["created_at"] = Math.round(sizing["created_at"]);
    if (sizing["updated_at"] != null) widths["updated_at"] = Math.round(sizing["updated_at"]);
    const next = Object.keys(widths).length > 0 ? widths : undefined;
    setColumnWidths(next);
    // Persist to view_settings in .object.yaml
    const newSettings = { ...viewSettings, column_widths: next };
    void fetch(
      `/api/workspace/objects/${encodeURIComponent(data.object.name)}/views`,
      {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ viewSettings: newSettings }),
      },
    ).catch(() => {});
  }, [data.fields, data.object.name, viewSettings]);

  // Fetch entries from server with current pagination/filter/sort/search state
  const fetchEntries = useCallback(async (opts?: {
    page?: number;
    pageSize?: number;
    filters?: FilterGroup;
    sort?: SortRule[];
    search?: string;
  }) => {
    const p = opts?.page ?? serverPage;
    const ps = opts?.pageSize ?? serverPageSize;
    const f = opts?.filters ?? filters;
    const s = opts?.sort ?? sortRules;
    const q = opts?.search ?? serverSearch;

    const params = new URLSearchParams();
    params.set("page", String(p));
    params.set("pageSize", String(ps));
    if (f && f.rules.length > 0) {
      params.set("filters", serializeFilters(f));
    }
    if (s && s.length > 0) {
      params.set("sort", JSON.stringify(s));
    }
    if (q) {
      params.set("search", q);
    }

    try {
      const res = await fetch(
        `/api/workspace/objects/${encodeURIComponent(data.object.name)}?${params.toString()}`
      );
      if (!res.ok) {return;}
      const result: ObjectData = await res.json();
      setEntries(result.entries);
      setTotalCount(result.totalCount ?? result.entries.length);
      setServerPage(result.page ?? p);
      setServerPageSize(result.pageSize ?? ps);
    } catch {
      // ignore
    }
  }, [serverPage, serverPageSize, filters, sortRules, serverSearch, data.object.name]);

  // Sync incoming object data. If a server query is active (filters/search/sort),
  // re-fetch with the active query instead of showing unfiltered parent entries.
  useEffect(() => {
    if (hasActiveServerQuery) {
      void fetchEntries();
      return;
    }
    setEntries(data.entries);
    setTotalCount(data.totalCount ?? data.entries.length);
  // eslint-disable-next-line react-hooks/exhaustive-deps -- only react to parent data updates
  }, [data.entries, data.totalCount]);

  // Sync saved views when data changes (e.g. SSE refresh from AI editing .object.yaml)
  useEffect(() => {
    setSavedViews(data.savedViews ?? []);
    if (data.viewSettings) {setViewSettings(data.viewSettings);}

    const decision = resolveActiveViewSyncDecision({
      savedViews: data.savedViews,
      activeView: data.activeView,
      currentActiveViewName: activeViewName,
      currentFilters: filters,
      currentViewColumns: viewColumns,
      currentColumnWidths: columnWidths,
      currentViewType: currentViewType,
      currentSettings: viewSettings,
    });
    if (decision?.shouldApply) {
      setFilters(decision.nextFilters);
      setViewColumns(decision.nextColumns);
      if (decision.nextColumnWidths !== undefined) setColumnWidths(decision.nextColumnWidths);
      setActiveViewName(decision.nextActiveViewName);
      if (decision.nextViewType) {setCurrentViewType(decision.nextViewType);}
      if (decision.nextSettings) {setViewSettings((prev) => ({ ...prev, ...decision.nextSettings }));}
      // Re-fetch with filters from the synchronized active view.
      void fetchEntries({ page: 1, filters: decision.nextFilters });
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data.savedViews, data.activeView]);

  // When filters change, reset to page 1 and re-fetch
  const handleFiltersChange = useCallback((newFilters: FilterGroup) => {
    setFilters(newFilters);
    setServerPage(1);
    void fetchEntries({ page: 1, filters: newFilters });
  }, [fetchEntries]);

  // Server-side search with debounce
  const handleServerSearch = useCallback((query: string) => {
    setServerSearch(query);
    if (searchTimerRef.current) {clearTimeout(searchTimerRef.current);}
    searchTimerRef.current = setTimeout(() => {
      setServerPage(1);
      void fetchEntries({ page: 1, search: query });
    }, 300);
  }, [fetchEntries]);

  // Server-side sort: when the user picks Sort ascending / descending in
  // a column header menu, ObjectTable translates TanStack's internal
  // sorting state into SortRule[] (keyed by field name) and forwards
  // here. We mirror it into `sortRules` so the URL effect persists it
  // and refetch with the new ORDER BY so subsequent pages stay
  // consistent (the previous behaviour only sorted the visible page
  // client-side, which broke the moment you paginated).
  const handleServerSort = useCallback((sort: SortRule[]) => {
    _setSortRules(sort.length > 0 ? sort : undefined);
    setServerPage(1);
    void fetchEntries({ page: 1, sort });
  }, [fetchEntries]);

  // Page change
  const handlePageChange = useCallback((page: number) => {
    setServerPage(page);
    void fetchEntries({ page });
  }, [fetchEntries]);

  // Page size change
  const handlePageSizeChange = useCallback((size: number) => {
    setServerPageSize(size);
    setServerPage(1);
    void fetchEntries({ page: 1, pageSize: size });
  }, [fetchEntries]);

  // Override onRefreshObject to re-fetch with current pagination state
  const handleRefresh = useCallback(() => {
    void fetchEntries();
    onRefreshObject();
  }, [fetchEntries, onRefreshObject]);

  // Use entries from server (already filtered server-side)
  const filteredEntries = entries;

  // ---- Stable props for ObjectTable ----
  // The ObjectTable / DataTable / row / cell tree is heavily memoized; if we
  // pass fresh function/object references on every parent render, every
  // memoization downstream busts and we end up re-rendering all 100 rows on
  // every state tick. Keep these stable.

  /** Open the entry detail modal for an entry in THIS object. */
  const handleEntryClick = useCallback(
    (entryId: string) => {
      onOpenEntry?.(data.object.name, entryId);
    },
    [onOpenEntry, data.object.name],
  );
  // Pass `undefined` (not a noop) when no parent handler exists so the
  // ObjectTable can still suppress the click affordance.
  const handleEntryClickProp = onOpenEntry ? handleEntryClick : undefined;

  /** Open the +Add entry modal. */
  const handleOpenAddModal = useCallback(() => {
    setShowAddModal(true);
  }, []);

  /** Server pagination prop, memoized so the object identity is stable
   * unless one of the actual values changes. */
  const serverPaginationProp = useMemo(
    () => ({
      totalCount,
      page: serverPage,
      pageSize: serverPageSize,
      onPageChange: handlePageChange,
      onPageSizeChange: handlePageSizeChange,
    }),
    [totalCount, serverPage, serverPageSize, handlePageChange, handlePageSizeChange],
  );

  // Save shared object views through the selected storage backend.
  const handleSaveView = useCallback(async (name: string) => {
    const newView: SavedView = {
      name,
      view_type: currentViewType,
      filters,
      columns: viewColumns,
      column_widths: columnWidths,
      settings: viewSettings,
    };
    const updated = [...savedViews.filter((v) => v.name !== name), newView];
    setSavedViews(updated);
    setActiveViewName(name);
    try {
      await fetch(
        `/api/workspace/objects/${encodeURIComponent(data.object.name)}/views`,
        {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ views: updated, activeView: name, viewSettings }),
        },
      );
    } catch {
      // ignore save errors
    }
  }, [filters, savedViews, data.object.name, currentViewType, viewColumns, columnWidths, viewSettings]);

  const handleLoadView = useCallback((view: SavedView) => {
    const newFilters = view.filters ?? emptyFilterGroup();
    setFilters(newFilters);
    setViewColumns(view.columns);
    setColumnWidths(view.column_widths);
    setActiveViewName(view.name);
    if (view.view_type) {setCurrentViewType(view.view_type);}
    if (view.settings) {setViewSettings((prev) => ({ ...prev, ...view.settings }));}
    setServerPage(1);
    void fetchEntries({ page: 1, filters: newFilters });
    void fetch(
      `/api/workspace/objects/${encodeURIComponent(data.object.name)}/views`,
      {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ activeView: view.name }),
      },
    ).catch(() => {});
  }, [fetchEntries, data.object.name]);

  const handleDeleteView = useCallback(async (name: string) => {
    const updated = savedViews.filter((v) => v.name !== name);
    setSavedViews(updated);
    if (activeViewName === name) {
      setActiveViewName(undefined);
      setFilters(emptyFilterGroup());
      setViewColumns(undefined);
    }
    try {
      await fetch(
        `/api/workspace/objects/${encodeURIComponent(data.object.name)}/views`,
        {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            views: updated,
            activeView: activeViewName === name ? undefined : activeViewName,
          }),
        },
      );
    } catch {
      // ignore
    }
  }, [savedViews, activeViewName, data.object.name]);

  const handleSetActiveView = useCallback(async (name: string | undefined) => {
    setActiveViewName(name);
    if (!name) {setViewColumns(undefined);}
    try {
      await fetch(
        `/api/workspace/objects/${encodeURIComponent(data.object.name)}/views`,
        {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ activeView: name ?? null }),
        },
      );
    } catch {
      // ignore
    }
  }, [data.object.name]);

  // View type change handler
  const handleViewTypeChange = useCallback((vt: ViewType) => {
    setCurrentViewType(vt);
  }, []);

  // View settings change handler (persists to .object.yaml)
  const handleViewSettingsChange = useCallback(async (newSettings: ViewTypeSettings) => {
    setViewSettings(newSettings);
    try {
      await fetch(
        `/api/workspace/objects/${encodeURIComponent(data.object.name)}/views`,
        {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ views: savedViews, activeView: activeViewName, viewSettings: newSettings }),
        },
      );
    } catch {
      // ignore
    }
  }, [savedViews, activeViewName, data.object.name]);

  // Resolve effective settings for current view type with auto-detection fallbacks
  const effectiveSettings = useMemo(() => {
    const activeView = savedViews.find((v) => v.name === activeViewName);
    const merged = resolveViewSettings(activeView?.settings, viewSettings);
    const fieldMetas = [
      ...data.fields.map((f) => ({ name: f.name, type: f.type })),
      { name: "created_at", type: "date" },
      { name: "updated_at", type: "date" },
    ];

    if (currentViewType === "kanban" && !merged.kanbanField) {
      merged.kanbanField = autoDetectViewField("kanban", "kanbanField", fieldMetas);
    }
    if (currentViewType === "calendar" && !merged.calendarDateField) {
      merged.calendarDateField = autoDetectViewField("calendar", "calendarDateField", fieldMetas);
    }
    if (currentViewType === "timeline" && !merged.timelineStartField) {
      merged.timelineStartField = autoDetectViewField("timeline", "timelineStartField", fieldMetas);
    }
    if (currentViewType === "gallery" && !merged.galleryTitleField) {
      merged.galleryTitleField = autoDetectViewField("gallery", "galleryTitleField", fieldMetas);
    }
    if (currentViewType === "list" && !merged.listTitleField) {
      merged.listTitleField = autoDetectViewField("list", "listTitleField", fieldMetas);
    }
    return merged;
  }, [currentViewType, viewSettings, savedViews, activeViewName, data.fields]);

  const handleDisplayFieldChange = async (fieldName: string) => {
    setUpdatingDisplayField(true);
    try {
      const res = await fetch(
        `/api/workspace/objects/${encodeURIComponent(data.object.name)}/display-field`,
        {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ displayField: fieldName }),
        },
      );
      if (res.ok) {
        onRefreshObject();
      }
    } catch {
      // ignore
    } finally {
      setUpdatingDisplayField(false);
    }
  };

  // Persist date changes from calendar/timeline drag-and-drop with optimistic UI
  const handleCalendarDateChange = useCallback(async (payload: CalendarDateChangePayload) => {
    const dateFieldName = effectiveSettings.calendarDateField;
    const endDateFieldName = effectiveSettings.calendarEndDateField;
    if (!dateFieldName) {return;}

    const fields: Record<string, string> = { [dateFieldName]: payload.newDate };
    if (endDateFieldName && payload.newEndDate) {
      fields[endDateFieldName] = payload.newEndDate;
    }

    // Optimistic update
    setEntries((prev) => prev.map((e) => {
      if (safeEntryId(e) !== payload.entryId) {return e;}
      const updated = { ...e, [dateFieldName]: payload.newDate };
      if (endDateFieldName && payload.newEndDate) {updated[endDateFieldName] = payload.newEndDate;}
      return updated;
    }));

    try {
      await fetch(
        `/api/workspace/objects/${encodeURIComponent(data.object.name)}/entries/${encodeURIComponent(payload.entryId)}`,
        { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ fields }) },
      );
    } catch { /* rollback happens on next SSE refresh */ }
  }, [effectiveSettings, data.object.name]);

  const handleTimelineDateChange = useCallback(async (payload: TimelineDateChangePayload) => {
    const startFieldName = effectiveSettings.timelineStartField;
    const endFieldName = effectiveSettings.timelineEndField;
    if (!startFieldName) {return;}

    const fields: Record<string, string> = { [startFieldName]: payload.newStartDate };
    if (endFieldName) {
      fields[endFieldName] = payload.newEndDate;
    }

    setEntries((prev) => prev.map((e) => {
      if (safeEntryId(e) !== payload.entryId) {return e;}
      const updated = { ...e, [startFieldName]: payload.newStartDate };
      if (endFieldName) {updated[endFieldName] = payload.newEndDate;}
      return updated;
    }));

    try {
      await fetch(
        `/api/workspace/objects/${encodeURIComponent(data.object.name)}/entries/${encodeURIComponent(payload.entryId)}`,
        { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ fields }) },
      );
    } catch { /* rollback happens on next SSE refresh */ }
  }, [effectiveSettings, data.object.name]);

  const displayFieldCandidates = data.fields.filter(
    (f) => !["relation", "boolean", "richtext"].includes(f.type),
  );

  const hasRelationFields = data.fields.some((f) => f.type === "relation");
  const hasReverseRelations =
    data.reverseRelations && data.reverseRelations.some(
      (rr) => Object.keys(rr.entries).length > 0,
    );

  const filterBarMembers = useMemo(
    () => members?.map((m) => ({ id: m.id, name: m.name })),
    [members],
  );
  const filterBarRelationOptions = useMemo(
    () => Object.fromEntries(
      Object.entries(data.relationLabels ?? {}).map(([fieldName, labels]) => [
        fieldName,
        Object.entries(labels).map(([id, name]) => ({ id, name })),
      ]),
    ),
    [data.relationLabels],
  );

  // Include synthetic timestamp columns so view settings pickers can find date fields
  const fieldsWithTimestamps = useMemo(() => [
    ...data.fields,
    { id: "created_at", name: "created_at", type: "date" } as typeof data.fields[number],
    { id: "updated_at", name: "updated_at", type: "date" } as typeof data.fields[number],
  ], [data.fields]);

  // Keep the unified search input in sync with external changes to serverSearch
  // (e.g. when loading a saved view that clears search).
  useEffect(() => {
    setGlobalFilter(serverSearch);
  }, [serverSearch]);

  // Unified search handler — drives the global filter (for live UI feedback)
  // and triggers the debounced server-side search.
  const handleGlobalFilterChange = useCallback(
    (value: string) => {
      setGlobalFilter(value);
      handleServerSearch(value);
    },
    [handleServerSearch],
  );
  const tableView = currentViewType === "table";

  return (
    <div className={`flex flex-col h-full min-w-0 overflow-hidden${tableView ? ` bulk-trades ${tableStyles.surface}` : ""}`}>
      {/* Unified toolbar — title + count, view switcher, search, filter, views, settings, refresh, +Add.
          Use `flex-wrap` so when the right panel is narrow the items wrap to
          a second row instead of overlapping each other. `overflow-x-auto`
          would also clip vertically (CSS quirk) and hide dropdown menus. */}
      <div
        data-table-part="toolbar"
        className="px-4 py-1.5 flex flex-wrap items-center gap-x-3 gap-y-1.5 flex-shrink-0 min-w-0"
        style={{ borderBottom: "1px solid var(--color-border)" }}
      >
        {/* Left: icon picker + title + count (shrinks first when space is tight) */}
        <div className="flex items-center gap-1.5 min-w-0 flex-shrink">
          <IconPicker
            value={data.object.icon ?? null}
            onChange={async (next) => {
              try {
                const res = await fetch(
                  `/api/workspace/objects/${encodeURIComponent(data.object.name)}/icon`,
                  {
                    method: "PATCH",
                    headers: { "content-type": "application/json" },
                    body: JSON.stringify({ icon: next }),
                  },
                );
                if (!res.ok) return;
              } catch {
                return;
              }
              onRefreshObject();
              notifyWorkspaceObjectsChanged();
              onRefreshTree?.();
            }}
            title={`Change icon for ${displayObjectName(data.object.name)}`}
          />
          <h1
            className={tableView ? "text-lg font-semibold tracking-tight truncate" : "text-sm font-semibold truncate"}
            style={{ color: "var(--color-text)" }}
            title={data.object.description || displayObjectName(data.object.name)}
          >
            {displayObjectName(data.object.name)}
          </h1>
          <span
            data-table-part="count"
            className="text-[11px] tabular-nums px-1.5 py-0.5 rounded-full flex-shrink-0"
            style={{
              color: "var(--color-text-muted)",
              background: "var(--color-surface)",
              border: "1px solid var(--color-border)",
            }}
            title={`${totalCount.toLocaleString()} ${totalCount === 1 ? "entry" : "entries"} · ${data.fields.length} fields`}
          >
            {totalCount.toLocaleString()}
          </span>
        </div>

        {/* Middle: icon-only view switcher */}
        <ViewTypeSwitcher value={currentViewType} onChange={handleViewTypeChange} />

        {/* Right: search, filter, views, settings, refresh, +Add.
            `ml-auto` pushes this cluster to the right edge whether the row
            wraps or not. */}
        <div className="ml-auto flex min-w-0 max-w-full flex-[1_1_280px] flex-wrap items-center justify-end gap-1.5">
          {/* Search input — shrinks/wraps before core actions disappear. */}
          <div
            data-table-part="search"
            className="flex min-w-[128px] max-w-[180px] flex-[1_1_150px] items-center gap-1.5 h-7 px-2 rounded-md focus-within:ring-2 focus-within:ring-(--color-accent)/30 transition-shadow"
            style={{
              border: "1px solid var(--color-border)",
              background: "var(--color-surface)",
            }}
          >
            <svg
              width="12"
              height="12"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
              className="shrink-0"
              style={{ color: "var(--color-text-muted)", opacity: 0.6 }}
            >
              <circle cx="11" cy="11" r="8" />
              <path d="m21 21-4.3-4.3" />
            </svg>
            <input
              type="text"
              value={globalFilter}
              onChange={(e) => handleGlobalFilterChange(e.target.value)}
              placeholder={`Search ${displayObjectName(data.object.name)}...`}
              className="w-full h-full text-[12px] bg-transparent outline-none border-0 p-0"
              style={{ color: "var(--color-text)" }}
            />
            {globalFilter && (
              <button
                type="button"
                onClick={() => handleGlobalFilterChange("")}
                className="shrink-0 h-4 w-4 rounded-full flex items-center justify-center cursor-pointer"
                style={{ color: "var(--color-text-muted)" }}
                title="Clear search"
              >
                <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                  <path d="M18 6 6 18" />
                  <path d="m6 6 12 12" />
                </svg>
              </button>
            )}
          </div>

          {/* Filter + Views (compact pills) */}
          <ObjectFilterBar
            fields={data.fields}
            filters={filters}
            onFiltersChange={handleFiltersChange}
            savedViews={savedViews}
            activeViewName={activeViewName}
            onSaveView={handleSaveView}
            onLoadView={handleLoadView}
            onDeleteView={handleDeleteView}
            onSetActiveView={handleSetActiveView}
            members={filterBarMembers}
            relationOptions={filterBarRelationOptions}
          />

          {/* Settings gear — description, display field, view-type settings, columns */}
          <ViewSettingsPopover
            viewType={currentViewType}
            settings={effectiveSettings}
            fields={fieldsWithTimestamps}
            onSettingsChange={handleViewSettingsChange}
            description={data.object.description}
            displayField={data.effectiveDisplayField}
            displayFieldCandidates={displayFieldCandidates}
            onDisplayFieldChange={handleDisplayFieldChange}
            updatingDisplayField={updatingDisplayField}
            columnVisibility={columnVisibility}
            onColumnVisibilityChange={handleColumnVisibilityChanged}
            stickyFirstColumn={stickyFirstColumn}
            onStickyFirstColumnChange={setStickyFirstColumn}
          />

          {/* Refresh */}
          <button
            type="button"
            onClick={handleRefresh}
            className={`flex items-center justify-center rounded-md hover:bg-[var(--color-surface-hover)] transition-colors cursor-pointer${tableView ? " w-8 h-8 border border-[var(--bt-border)] bg-[var(--bt-surface)]" : " w-7 h-7"}`}
            style={{ color: "var(--color-text-muted)" }}
            title="Refresh"
            aria-label="Refresh"
          >
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <path d="M21 12a9 9 0 0 0-9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" />
              <path d="M3 3v5h5" />
              <path d="M3 12a9 9 0 0 0 9 9 9.75 9.75 0 0 0 6.74-2.74L21 16" />
              <path d="M16 21h5v-5" />
            </svg>
          </button>

          {/* Add entry button */}
          <button
            type="button"
            onClick={() => setShowAddModal(true)}
            className="flex items-center gap-1 h-7 px-2.5 rounded-md text-[12px] font-medium cursor-pointer transition-colors"
            style={{
              background: "var(--color-accent-fill)",
              color: "var(--color-accent-foreground)",
            }}
            title={`Add ${displayObjectNameSingular(data.object.name)}`}
          >
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
              <path d="M12 5v14" />
              <path d="M5 12h14" />
            </svg>
            <span className="hidden md:inline">Add</span>
          </button>
        </div>
      </div>

      {/* View renderer — full-width, no padding */}
      <div className="flex-1 min-h-0 overflow-hidden">
        {currentViewType === "kanban" && (
          <div className={`h-full overflow-auto ${data.object.name === "work_task" ? "p-0" : "px-6 py-4"}`}>
            <ObjectKanban
              objectName={data.object.name}
              fields={data.fields}
              entries={filteredEntries}
              statuses={data.statuses}
              members={members}
              relationLabels={data.relationLabels}
              groupFieldName={effectiveSettings.kanbanField}
              hiddenColumns={effectiveSettings.kanbanHiddenColumns}
              accordionGroupFieldName={data.object.name === "work_task" ? "Project" : undefined}
              onEntryClick={handleEntryClickProp}
              onRefresh={handleRefresh}
            />
          </div>
        )}
        {currentViewType === "table" && (
          <ObjectTable
            objectName={data.object.name}
            fields={data.fields}
            displayField={data.effectiveDisplayField}
            entries={filteredEntries}
            members={members}
            relationLabels={data.relationLabels}
            relationFaviconUrls={data.relationFaviconUrls}
            reverseRelations={data.reverseRelations}
            onNavigateToObject={onNavigateToObject}
            onNavigateToEntry={onOpenEntry}
            onEntryClick={handleEntryClickProp}
            onRefresh={handleRefresh}
            activeEntryId={activeEntryId}
            columnVisibility={columnVisibility}
            onColumnVisibilityChanged={handleColumnVisibilityChanged}
            columnSizing={columnSizing}
            onColumnSizingChanged={handleColumnSizingChanged}
            serverPagination={serverPaginationProp}
            onServerSearch={handleServerSearch}
            onServerSort={handleServerSort}
            hideInternalToolbar
            globalFilter={globalFilter}
            onGlobalFilterChange={handleGlobalFilterChange}
            stickyFirstColumnValue={stickyFirstColumn}
            onStickyFirstColumnChange={setStickyFirstColumn}
            onAddRequest={handleOpenAddModal}
            onSelectionContextChange={onSelectionContextChange}
          />
        )}
        {currentViewType === "calendar" && (
          <div className="h-full overflow-auto px-6 py-4">
            <ObjectCalendar
              objectName={data.object.name}
              fields={data.fields}
              entries={filteredEntries}
              dateField={effectiveSettings.calendarDateField ?? ""}
              endDateField={effectiveSettings.calendarEndDateField}
              mode={effectiveSettings.calendarMode ?? "month"}
              onModeChange={(mode) => handleViewSettingsChange({ ...effectiveSettings, calendarMode: mode })}
              members={members}
              onEntryClick={handleEntryClickProp}
              onEntryDateChange={handleCalendarDateChange}
            />
          </div>
        )}
        {currentViewType === "timeline" && (
          <div className="h-full overflow-auto px-6 py-4">
            <ObjectTimeline
              objectName={data.object.name}
              fields={data.fields}
              entries={filteredEntries}
              startDateField={effectiveSettings.timelineStartField ?? ""}
              endDateField={effectiveSettings.timelineEndField}
              groupField={effectiveSettings.timelineGroupField}
              zoom={effectiveSettings.timelineZoom ?? "week"}
              onZoomChange={(zoom) => handleViewSettingsChange({ ...effectiveSettings, timelineZoom: zoom })}
              members={members}
              onEntryClick={handleEntryClickProp}
              onEntryDateChange={handleTimelineDateChange}
            />
          </div>
        )}
        {currentViewType === "gallery" && (
          <div className="h-full overflow-auto px-6 py-4">
            <ObjectGallery
              objectName={data.object.name}
              fields={data.fields}
              entries={filteredEntries}
              titleField={effectiveSettings.galleryTitleField}
              coverField={effectiveSettings.galleryCoverField}
              members={members}
              relationLabels={data.relationLabels}
              onEntryClick={handleEntryClickProp}
            />
          </div>
        )}
        {currentViewType === "list" && (
          <div className="h-full overflow-auto px-6 py-4">
            <ObjectList
              objectName={data.object.name}
              fields={data.fields}
              entries={filteredEntries}
              titleField={effectiveSettings.listTitleField}
              subtitleField={effectiveSettings.listSubtitleField}
              members={members}
              onEntryClick={handleEntryClickProp}
            />
          </div>
        )}
      </div>

      {/* Add entry modal — lifted here so +Add works from any view */}
      {showAddModal && (
        <AddEntryModal
          objectName={data.object.name}
          fields={data.fields.filter((f) => f.type !== "action")}
          members={members}
          onClose={() => setShowAddModal(false)}
          onSaved={handleRefresh}
        />
      )}
    </div>
  );
}

// --- Directory Listing ---

function DirectoryListing({
  node,
  onNodeSelect,
}: {
  node: TreeNode;
  onNodeSelect: (node: TreeNode) => void;
}) {
  const children = node.children ?? [];

  const titleText = node.type === "object" ? displayObjectName(node.name) : node.name;

  return (
    <div className="p-6 max-w-4xl mx-auto">
      <h1
        className={`font-instrument text-3xl tracking-tight mb-1${node.type === "object" ? "" : " capitalize"}`}
        style={{ color: "var(--color-text)" }}
      >
        {titleText}
      </h1>
      <p className="text-sm mb-6" style={{ color: "var(--color-text-muted)" }}>
        {children.length} items
      </p>

      {children.length === 0 ? (
        <p className="text-sm" style={{ color: "var(--color-text-muted)" }}>
          This folder is empty.
        </p>
      ) : (
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
          {children.map((child) => (
            <button
              type="button"
              key={child.path}
              onClick={() => onNodeSelect(child)}
              className="flex items-center gap-3 p-4 rounded-2xl text-left transition-all duration-100 cursor-pointer"
              style={{
                background: "var(--color-surface)",
                border: "1px solid var(--color-border)",
                boxShadow: "var(--shadow-sm)",
              }}
              onMouseEnter={(e) => {
                (e.currentTarget as HTMLElement).style.borderColor =
                  "var(--color-border-strong)";
                (e.currentTarget as HTMLElement).style.transform = "translateY(-1px)";
              }}
              onMouseLeave={(e) => {
                (e.currentTarget as HTMLElement).style.borderColor =
                  "var(--color-border)";
                (e.currentTarget as HTMLElement).style.transform = "translateY(0)";
              }}
            >
              <span
                className="w-10 h-10 rounded-xl flex items-center justify-center flex-shrink-0"
                style={{
                  background:
                    child.type === "object"
                      ? "var(--color-chip-object)"
                      : child.type === "document"
                        ? "var(--color-chip-document)"
                        : child.type === "database"
                          ? "var(--color-chip-database)"
                          : child.type === "report"
                            ? "var(--color-chip-report)"
                            : "var(--color-surface-hover)",
                  color:
                    child.type === "object"
                      ? "var(--color-chip-object-text)"
                      : child.type === "document"
                        ? "var(--color-chip-document-text)"
                        : child.type === "database"
                          ? "var(--color-chip-database-text)"
                          : child.type === "report"
                            ? "var(--color-chip-report-text)"
                            : "var(--color-text-muted)",
                }}
              >
                <NodeTypeIcon type={child.type} />
              </span>
              <div className="min-w-0 flex-1">
                <div
                  className="text-sm font-medium truncate"
                  style={{ color: "var(--color-text)" }}
                >
                  {child.type === "object"
                    ? displayObjectName(child.name)
                    : child.name.replace(/\.md$/, "")}
                </div>
                <div
                  className="text-xs capitalize"
                  style={{ color: "var(--color-text-muted)" }}
                >
                  {child.type}
                  {child.children ? ` (${child.children.length})` : ""}
                </div>
              </div>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

// --- Shared icon for node types ---

function NodeTypeIcon({ type }: { type: string }) {
  switch (type) {
    case "object":
      return (
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <path d="M12 3v18" /><rect width="18" height="18" x="3" y="3" rx="2" /><path d="M3 9h18" /><path d="M3 15h18" />
        </svg>
      );
    case "document":
      return (
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z" /><path d="M14 2v4a2 2 0 0 0 2 2h4" /><path d="M10 9H8" /><path d="M16 13H8" /><path d="M16 17H8" />
        </svg>
      );
    case "folder":
      return (
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z" />
        </svg>
      );
    case "database":
      return (
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <ellipse cx="12" cy="5" rx="9" ry="3" />
          <path d="M3 5V19A9 3 0 0 0 21 19V5" />
          <path d="M3 12A9 3 0 0 0 21 12" />
        </svg>
      );
    case "report":
      return (
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <line x1="12" x2="12" y1="20" y2="10" />
          <line x1="18" x2="18" y1="20" y2="4" />
          <line x1="6" x2="6" y1="20" y2="14" />
        </svg>
      );
    default:
      return (
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z" /><path d="M14 2v4a2 2 0 0 0 2 2h4" />
        </svg>
      );
  }
}
