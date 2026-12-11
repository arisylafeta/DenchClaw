"use client";

import { startVisiblePoll } from "@/lib/visible-poll";
import { useChat } from "@ai-sdk/react";
import { DefaultChatTransport, type UIMessage } from "ai";
import { parseConversationAccess, parseConversationKey } from "@/lib/hermes-conversations";
import type { ConversationAccess, HermesConversation } from "@/lib/hermes-conversations";
import { useNativeHermesChat } from "@/lib/hermes-chat/use-native-chat";
import { initialSubagents } from "@/lib/hermes-chat/subagents";
import { slashNotice } from "@/lib/hermes-chat/event-notices";
import { noticeForRow } from "@/lib/hermes-chat/notice";
import { NoticeLine } from "./chat-native/notice-line";
import { NativeTranscript, PromptDock, ReadOnlyNotice } from "./chat-native";
import { NativeModelControls } from "./chat-native/model-controls";
import { NativeSlashComposer } from "./chat-native/slash-commands";
import { isBusyRefusal, routeSlashResult, slashNeedsIdleSession, slashVisible } from "@/lib/hermes-chat/slash-commands";
import { GroupAuthor } from "./workspace/group-chat";
import { GroupActivity, GroupWorkTrace, type GroupSettlement } from "./chat-native/group-activity";
import type { RoomDriver } from "@/lib/hermes-native";
import type { HermesParticipant } from "@/lib/hermes-conversations";
type GroupDetail = { conversation?: { working?: boolean | null; participants?: HermesParticipant[]; access?: unknown }; driver?: RoomDriver; settled?: GroupSettlement[]; messages?: Array<{ id: string; role: "user" | "assistant"; text?: string; content?: string; profile?: string; name?: string; memberId?: string; turnId?: string; createdAt?: number }>; cursor?: number };
import { Fragment } from "react";
import {
	forwardRef,
	useCallback,
	useEffect,
	useLayoutEffect,
	useImperativeHandle,
	useMemo,
	useRef,
	useState,
} from "react";
import { HeroSuggestions } from "./hero-suggestions";
import { ChatMessage } from "./chat-message";
import { ChatEditor, type ChatEditorHandle } from "./tiptap/chat-editor";
import { ChatVoiceInputButton } from "./chat-voice-input-button";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuTrigger,
} from "./ui/dropdown-menu";
import type {
	SidebarGatewaySession,
	SidebarSubagentInfo,
	WebSession,
} from "./workspace/chat-sessions-sidebar";
import { ChatTranscriptSkeleton } from "./chat-loading-skeleton";
import { useAgentNotifications } from "@/lib/hermes-chat/use-agent-notifications";
import { ProfileAvatar } from "./workspace/profile-avatar";
import { UnicodeSpinner } from "./unicode-spinner";
import composerStyles from "./chat-composer.module.css";
import { Dialog, DialogContent } from "./ui/dialog";
import type { ChatPanelRuntimeState } from "@/lib/chat-session-registry";
import {
	getStreamActivityLabel,
	getIncompleteAssistantReplyReason,
	hasAssistantPostToolText,
	hasAssistantText,
	hasAssistantToolActivity,
} from "./chat-stream-status";
import type { ChatModelOption } from "@/lib/chat-models";
import { prepareFilesForChatUpload } from "@/lib/chat-image-preparation";
import { formatTableSelectionContext, type TableSelectionContext } from "@/lib/table-selection";
import type { WorkspaceContext } from "@/lib/agent-message";

// ── Attachment types & helpers ──

type AttachedFile = {
	id: string;
	name: string;
	path: string;
	/** True while the file is still uploading to the server. */
	uploading?: boolean;
	/** Local blob URL for instant preview before upload completes. */
	localUrl?: string;
};

type ChatCloudState = {
	status: "no_key" | "invalid_key" | "valid";
	isDenchPrimary: boolean;
	elevenLabsEnabled: boolean;
	selectedDenchModel: string | null;
	models: ChatModelOption[];
};

const CHAT_BOTTOM_THRESHOLD_PX = 80;

type ChatScrollMetrics = Pick<HTMLElement, "clientHeight" | "scrollHeight" | "scrollTop">;
type ChatScrollTarget = {
	scrollHeight: number;
	scrollTo: (options: ScrollToOptions) => void;
};

export function getChatDistanceFromBottom({
	clientHeight,
	scrollHeight,
	scrollTop,
}: ChatScrollMetrics): number {
	return scrollHeight - scrollTop - clientHeight;
}

export function isChatScrolledAwayFromBottom(
	metrics: ChatScrollMetrics,
	threshold = CHAT_BOTTOM_THRESHOLD_PX,
): boolean {
	return getChatDistanceFromBottom(metrics) > threshold;
}

export function scrollChatToBottom(
	el: ChatScrollTarget,
	behavior: ScrollBehavior = "auto",
): void {
	el.scrollTo({ top: el.scrollHeight, behavior });
}

function asRecord(value: unknown): Record<string, unknown> | null {
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		return null;
	}
	return value as Record<string, unknown>;
}

function normalizeChatModelOption(value: unknown): ChatModelOption | null {
	const record = asRecord(value);
	if (!record) {
		return null;
	}
	const stableId =
		typeof record.stableId === "string" && record.stableId.trim()
			? record.stableId.trim()
			: null;
	const displayName =
		typeof record.displayName === "string" && record.displayName.trim()
			? record.displayName.trim()
			: null;
	const provider =
		typeof record.provider === "string" && record.provider.trim()
			? record.provider.trim()
			: null;
	if (!stableId || !displayName || !provider) {
		return null;
	}
	const catalogIdRaw =
		typeof record.id === "string" && record.id.trim() ? record.id.trim() : null;
	const catalogId =
		catalogIdRaw && catalogIdRaw !== stableId ? catalogIdRaw : undefined;
	return {
		stableId,
		...(catalogId ? { catalogId } : {}),
		displayName,
		provider,
		reasoning: Boolean(record.reasoning),
	};
}

function normalizeChatCloudState(value: unknown): ChatCloudState | null {
	const record = asRecord(value);
	if (!record) {
		return null;
	}
	const models = Array.isArray(record.models)
		? record.models
				.map(normalizeChatModelOption)
				.filter((model): model is ChatModelOption => model !== null)
		: [];
	return {
		status:
			record.status === "no_key" || record.status === "invalid_key" || record.status === "valid"
				? record.status
				: "no_key",
		isDenchPrimary: Boolean(record.isDenchPrimary),
		elevenLabsEnabled: Boolean(record.elevenLabsEnabled),
		selectedDenchModel:
			typeof record.selectedDenchModel === "string" &&
			record.selectedDenchModel.trim()
				? record.selectedDenchModel.trim()
				: null,
		models,
	};
}

function getFileCategory(
	name: string,
): "image" | "video" | "audio" | "pdf" | "code" | "document" | "other" {
	const ext = name.split(".").pop()?.toLowerCase() ?? "";
	if (
		[
			"jpg", "jpeg", "png", "gif", "webp", "svg", "bmp",
			"ico", "tiff", "heic",
		].includes(ext)
	)
		{return "image";}
	if (["mp4", "webm", "mov", "avi", "mkv", "flv"].includes(ext))
		{return "video";}
	if (["mp3", "wav", "ogg", "aac", "flac", "m4a"].includes(ext))
		{return "audio";}
	if (ext === "pdf") {return "pdf";}
	if (
		[
			"js", "ts", "tsx", "jsx", "py", "rb", "go", "rs", "java",
			"cpp", "c", "h", "css", "html", "json", "yaml", "yml",
			"toml", "md", "sh", "bash", "sql", "swift", "kt",
		].includes(ext)
	)
		{return "code";}
	if (
		[
			"doc", "docx", "xls", "xlsx", "ppt", "pptx", "txt",
			"rtf", "csv", "pages", "numbers", "key",
		].includes(ext)
	)
		{return "document";}
	return "other";
}

function shortenPath(path: string): string {
	return path
		.replace(/^\/Users\/[^/]+/, "~")
		.replace(/^\/home\/[^/]+/, "~")
		.replace(/^[A-Z]:\\Users\\[^\\]+/, "~");
}

const categoryMeta: Record<string, { bg: string; fg: string }> = {
	image: { bg: "rgba(16, 185, 129, 0.12)", fg: "#10b981" },
	video: { bg: "rgba(139, 92, 246, 0.12)", fg: "#8b5cf6" },
	audio: { bg: "rgba(245, 158, 11, 0.12)", fg: "#f59e0b" },
	pdf: { bg: "rgba(239, 68, 68, 0.12)", fg: "#ef4444" },
	code: { bg: "rgba(59, 130, 246, 0.12)", fg: "#3b82f6" },
	document: { bg: "rgba(107, 114, 128, 0.12)", fg: "#6b7280" },
	other: { bg: "rgba(107, 114, 128, 0.08)", fg: "#9ca3af" },
};

function FileTypeIcon({ category }: { category: string }) {
	const props = {
		width: 16,
		height: 16,
		viewBox: "0 0 24 24",
		fill: "none",
		stroke: "currentColor",
		strokeWidth: 2,
		strokeLinecap: "round" as const,
		strokeLinejoin: "round" as const,
	};
	switch (category) {
		case "image":
			return (
				<svg {...props}>
					<rect width="18" height="18" x="3" y="3" rx="2" ry="2" />
					<circle cx="9" cy="9" r="2" />
					<path d="m21 15-3.086-3.086a2 2 0 0 0-2.828 0L6 21" />
				</svg>
			);
		case "video":
			return (
				<svg {...props}>
					<path d="m16 13 5.223 3.482a.5.5 0 0 0 .777-.416V7.87a.5.5 0 0 0-.752-.432L16 10.5" />
					<rect x="2" y="6" width="14" height="12" rx="2" />
				</svg>
			);
		case "audio":
			return (
				<svg {...props}>
					<path d="M9 18V5l12-2v13" />
					<circle cx="6" cy="18" r="3" />
					<circle cx="18" cy="16" r="3" />
				</svg>
			);
		case "pdf":
			return (
				<svg {...props}>
					<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
					<path d="M14 2v6h6" />
					<path d="M10 13h4" />
					<path d="M10 17h4" />
				</svg>
			);
		case "code":
			return (
				<svg {...props}>
					<polyline points="16 18 22 12 16 6" />
					<polyline points="8 6 2 12 8 18" />
				</svg>
			);
		case "document":
			return (
				<svg {...props}>
					<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
					<path d="M14 2v6h6" />
					<path d="M16 13H8" />
					<path d="M16 17H8" />
					<path d="M10 9H8" />
				</svg>
			);
		default:
			return (
				<svg {...props}>
					<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
					<path d="M14 2v6h6" />
				</svg>
			);
	}
}

function QueueItem({
	msg,
	idx,
	onEdit,
	onSendNow,
	onRemove,
}: {
	msg: QueuedMessage;
	idx: number;
	onEdit: (id: string, text: string) => void;
	onSendNow: (id: string) => void;
	onRemove: (id: string) => void;
}) {
	const [editing, setEditing] = useState(false);
	const [draft, setDraft] = useState(msg.text);
	const inputRef = useRef<HTMLTextAreaElement>(null);

	const autoResize = () => {
		const el = inputRef.current;
		if (!el) {return;}
		el.style.height = "auto";
		el.style.height = `${el.scrollHeight}px`;
	};

	useEffect(() => {
		if (editing) {
			inputRef.current?.focus();
			const len = inputRef.current?.value.length ?? 0;
			inputRef.current?.setSelectionRange(len, len);
			autoResize();
		}
	}, [editing]);

	const commitEdit = () => {
		const trimmed = draft.trim();
		if (trimmed && trimmed !== msg.text) {
			onEdit(msg.id, trimmed);
		} else {
			setDraft(msg.text);
		}
		setEditing(false);
	};

	return (
		<div
			className={`flex items-start gap-2.5 group py-2 ${idx > 0 ? "border-t" : ""}`}
			style={idx > 0 ? { borderColor: "var(--color-border)" } : undefined}
		>
			<span
				className="shrink-0 mt-px text-[11px] font-medium tabular-nums w-4"
				style={{ color: "var(--color-text-muted)" }}
			>
				{idx + 1}
			</span>
			{editing ? (
				<textarea
					ref={inputRef}
					className="font-bookerly flex-1 text-[14px] leading-[1.5] min-w-0 resize-none rounded-md px-2 py-1 outline-none"
					style={{
						color: "var(--color-text-secondary)",
						background: "var(--color-bg)",
						border: "1px solid var(--color-border)",
					}}
					rows={1}
					value={draft}
					onChange={(e) => { setDraft(e.target.value); autoResize(); }}
					onBlur={commitEdit}
					onKeyDown={(e) => {
						if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); commitEdit(); }
						if (e.key === "Escape") { setDraft(msg.text); setEditing(false); }
					}}
				/>
			) : (
				<div className="flex-1 min-w-0 flex items-center gap-2">
					{msg.attachedFiles.length > 0 && (
						<div className="flex gap-1 shrink-0">
							{msg.attachedFiles.map((af) => {
								const cat = getFileCategory(af.name);
								const src = cat === "image"
									? (af.localUrl || `/api/workspace/raw-file?path=${encodeURIComponent(af.path)}`)
									: af.path ? `/api/workspace/thumbnail?path=${encodeURIComponent(af.path)}&size=100` : undefined;
								return (
									<img
										key={af.id}
										src={src}
										alt={af.name}
										className="rounded object-cover"
										style={{ height: 28, width: 28, background: "var(--color-surface-hover)" }}
										onError={(e) => { (e.currentTarget as HTMLImageElement).style.display = "none"; }}
									/>
								);
							})}
						</div>
					)}
					<p
						className="font-bookerly text-[14px] leading-[1.5] line-clamp-1 min-w-0"
						style={{ color: "var(--color-text-secondary)" }}
					>
						{msg.text || `${msg.attachedFiles.length} ${msg.attachedFiles.length === 1 ? "file" : "files"}`}
					</p>
				</div>
			)}
			{!editing && (
			<div className="flex items-center gap-1 shrink-0 md:opacity-0 md:group-hover:opacity-100 transition-opacity">
				{/* Edit */}
				<button
					type="button"
					className="rounded-md p-1 transition-colors hover:bg-stone-100 dark:hover:bg-stone-800"
					title="Edit message"
					onClick={() => { setDraft(msg.text); setEditing(true); }}
				>
						<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="text-stone-400">
							<path d="M12 3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7" />
							<path d="M18.375 2.625a1 1 0 0 1 3 3l-9.013 9.014a2 2 0 0 1-.853.505l-2.873.84a.5.5 0 0 1-.62-.62l.84-2.873a2 2 0 0 1 .506-.852z" />
						</svg>
					</button>
					{/* Send now */}
					<button
						type="button"
						className="rounded-md p-1 transition-colors hover:bg-stone-100 dark:hover:bg-stone-800"
						title="Send now"
						onClick={() => onSendNow(msg.id)}
					>
						<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="text-stone-400">
							<path d="M12 19V5" />
							<path d="m5 12 7-7 7 7" />
						</svg>
					</button>
					{/* Delete */}
					<button
						type="button"
						className="rounded-md p-1 transition-colors hover:bg-stone-100 dark:hover:bg-stone-800"
						title="Remove from queue"
						onClick={() => onRemove(msg.id)}
					>
						<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="text-stone-400">
							<path d="M3 6h18" />
							<path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6" />
							<path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2" />
						</svg>
					</button>
				</div>
			)}
		</div>
	);
}

function AttachmentStrip({
	files,
	compact,
	onRemove,
	onClearAll: _onClearAll,
}: {
	files: AttachedFile[];
	compact?: boolean;
	onRemove: (id: string) => void;
	onClearAll: () => void;
}) {
	const [previewSrc, setPreviewSrc] = useState<string | null>(null);

	if (files.length === 0) {return null;}

	return (
		<div className={`${compact ? "px-2" : "px-3"} pt-2`}>
			<div
				className="flex gap-2 overflow-x-auto pb-1"
				style={{ scrollbarWidth: "thin" }}
			>
				{files.map((af) => {
					const category = getFileCategory(
						af.name,
					);
					const meta =
						categoryMeta[category] ??
						categoryMeta.other;
					const short = shortenPath(af.path);

					return (
						<div
							key={af.id}
							className="relative group flex-shrink-0 rounded-xl overflow-hidden"
							style={{
								background:
									"var(--color-surface-hover)",
								border: "1px solid var(--color-border)",
							}}
						>
							{/* Remove button */}
							<button
								type="button"
								onClick={() =>
									onRemove(af.id)
								}
								className="absolute top-1 right-1 z-10 w-[18px] h-[18px] rounded-full flex items-center justify-center md:opacity-0 md:group-hover:opacity-100 transition-opacity"
								style={{
									background:
										"rgba(0,0,0,0.55)",
									color: "white",
									backdropFilter:
										"blur(4px)",
								}}
							>
								<svg
									width="8"
									height="8"
									viewBox="0 0 24 24"
									fill="none"
									stroke="currentColor"
									strokeWidth="3"
									strokeLinecap="round"
								>
									<path d="M18 6 6 18" />
									<path d="m6 6 12 12" />
								</svg>
							</button>

							{category === "image" ? (
								<img
									src={af.localUrl || `/api/workspace/raw-file?path=${encodeURIComponent(af.path)}`}
									alt={af.name}
									className="block rounded-xl object-cover cursor-pointer transition-all duration-200 hover:opacity-95"
									style={{
										height: 80,
										width: "auto",
										minWidth: 60,
										maxWidth: 140,
										opacity: af.uploading ? 0.6 : 1,
										background: "var(--color-bg-secondary)",
									}}
									onClick={() => {
										const src = af.localUrl || `/api/workspace/raw-file?path=${encodeURIComponent(af.path)}`;
										setPreviewSrc(src);
									}}
									onError={(e) => {
										(e.currentTarget as HTMLImageElement).style.display = "none";
									}}
								/>
							) : category === "pdf" && af.path ? (
								/* PDF thumbnail via Quick Look */
								<img
									src={`/api/workspace/thumbnail?path=${encodeURIComponent(af.path)}&size=200`}
									alt={af.name}
									className="block rounded-xl object-cover"
									style={{
										height: 80,
										width: "auto",
										minWidth: 60,
										maxWidth: 140,
										opacity: af.uploading ? 0.6 : 1,
										background: "var(--color-bg-secondary)",
									}}
									onError={(e) => {
										(e.currentTarget as HTMLImageElement).style.display = "none";
									}}
								/>
							) : (
								<div className="flex items-center gap-2.5 px-3 py-2.5" style={{ opacity: af.uploading ? 0.6 : 1 }}>
									<div
										className="w-8 h-8 rounded-lg flex items-center justify-center shrink-0"
										style={{
											background: meta.bg,
											color: meta.fg,
										}}
									>
										<FileTypeIcon category={category} />
									</div>
									<div className="min-w-0 max-w-[140px]">
										<p
											className="text-[11px] font-medium truncate"
											style={{ color: "var(--color-text)" }}
											title={af.path || af.name}
										>
											{af.name}
										</p>
										<p
											className="text-[9px] truncate"
											style={{ color: "var(--color-text-muted)" }}
											title={af.path || af.name}
										>
											{af.uploading ? "Uploading..." : short}
										</p>
									</div>
								</div>
							)}
						</div>
					);
				})}
			</div>

			<Dialog open={previewSrc !== null} onOpenChange={(open) => { if (!open) {setPreviewSrc(null);} }}>
				<DialogContent className="!max-w-[90vw] !w-auto !p-0 !rounded-2xl !bg-transparent !border-none !shadow-[0_0_120px_rgba(0,0,0,0.4)]" showCloseButton={false}>
					<button
						type="button"
						onClick={() => setPreviewSrc(null)}
						className="absolute top-3 right-3 z-10 w-7 h-7 rounded-full flex items-center justify-center cursor-pointer outline-none transition-all hover:opacity-85"
						style={{ background: "rgba(0,0,0,0.55)", color: "white", backdropFilter: "blur(4px)", boxShadow: "0 2px 8px rgba(0,0,0,0.3)" }}
					>
						<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round"><path d="M18 6 6 18" /><path d="m6 6 12 12" /></svg>
					</button>
					{previewSrc && (
						<img
							src={previewSrc}
							alt="Preview"
							className="block rounded-xl"
							style={{ maxHeight: "80vh", maxWidth: "85vw", objectFit: "contain" }}
						/>
					)}
				</DialogContent>
			</Dialog>
		</div>
	);
}

// ── SSE stream parser for reconnection ──
// Converts raw SSE events (AI SDK v6 wire format) into UIMessage parts.

type ParsedPart =
	| { type: "text"; text: string }
	| { type: "user-message"; id?: string; text: string }
	| { type: "reasoning"; text: string; state?: string }
	| {
			type: "dynamic-tool";
			toolName: string;
			toolCallId: string;
			state: string;
			input?: Record<string, unknown>;
			output?: Record<string, unknown>;
			preliminary?: boolean;
		};

export function createStreamParser() {
	const parts: ParsedPart[] = [];
	let currentTextIdx = -1;
	let currentReasoningIdx = -1;

	function processEvent(event: Record<string, unknown>) {
		const t = event.type as string;

		switch (t) {
			case "user-message":
				currentTextIdx = -1;
				currentReasoningIdx = -1;
				parts.push({
					type: "user-message",
					id: event.id as string | undefined,
					text: (event.text as string) ?? "",
				});
				break;
			case "reasoning-start":
				parts.push({
					type: "reasoning",
					text: "",
					state: "streaming",
				});
				currentReasoningIdx = parts.length - 1;
				break;
			case "reasoning-delta": {
				if (currentReasoningIdx >= 0) {
					const p = parts[currentReasoningIdx] as {
						type: "reasoning";
						text: string;
					};
					p.text += event.delta as string;
				}
				break;
			}
			case "reasoning-end":
				if (currentReasoningIdx >= 0) {
					const p = parts[currentReasoningIdx] as {
						type: "reasoning";
						state?: string;
					};
					delete p.state;
				}
				currentReasoningIdx = -1;
				break;
			case "text-start":
				parts.push({ type: "text", text: "" });
				currentTextIdx = parts.length - 1;
				break;
			case "text-delta": {
				if (currentTextIdx >= 0) {
					const p = parts[currentTextIdx] as {
						type: "text";
						text: string;
					};
					p.text += event.delta as string;
				}
				break;
			}
			case "text-end":
				currentTextIdx = -1;
				break;
			case "tool-input-start":
				for (let i = parts.length - 1; i >= 0; i--) {
					const p = parts[i];
					if (
						p.type === "dynamic-tool" &&
						p.toolCallId === event.toolCallId
					) {
						p.toolName = event.toolName as string;
						p.state = "input-available";
						if (!p.input) {
							p.input = {};
						}
						return;
					}
				}
				parts.push({
					type: "dynamic-tool",
					toolCallId: event.toolCallId as string,
					toolName: event.toolName as string,
					state: "input-available",
					input: {},
				});
				break;
			case "tool-input-available":
				for (let i = parts.length - 1; i >= 0; i--) {
					const p = parts[i];
					if (
						p.type === "dynamic-tool" &&
						p.toolCallId === event.toolCallId
					) {
						p.input =
							(event.input as Record<string, unknown>) ??
							{};
						break;
					}
				}
				break;
			case "tool-output-partial":
				for (let i = parts.length - 1; i >= 0; i--) {
					const p = parts[i];
					if (
						p.type === "dynamic-tool" &&
						p.toolCallId === event.toolCallId
					) {
						p.preliminary = true;
						p.output =
							(event.output as Record<
								string,
								unknown
							>) ?? {};
						break;
					}
				}
				break;
			case "tool-output-available":
				for (let i = parts.length - 1; i >= 0; i--) {
					const p = parts[i];
					if (
						p.type === "dynamic-tool" &&
						p.toolCallId === event.toolCallId
					) {
						if (event.preliminary === true) {
							p.preliminary = true;
							p.state = "input-available";
						} else {
							delete p.preliminary;
							p.state = "output-available";
						}
						p.output =
							(event.output as Record<
								string,
								unknown
							>) ?? {};
						break;
					}
				}
				break;
			case "tool-output-error":
				for (let i = parts.length - 1; i >= 0; i--) {
					const p = parts[i];
					if (
						p.type === "dynamic-tool" &&
						p.toolCallId === event.toolCallId
					) {
						p.state = "error";
						p.output = {
							error: event.errorText as string,
						};
						break;
					}
				}
				break;
		}
	}

	return {
		processEvent,
		getParts: (): ParsedPart[] => parts.map((p) => ({ ...p })),
	};
}

/** Imperative handle for parent-driven session control (main page). */
export type ChatPanelHandle = {
	loadSession: (sessionId: string) => Promise<void>;
	newSession: () => Promise<void>;
	/** Create a new session and immediately send a message. */
	sendNewMessage: (text: string) => Promise<void>;
	/** Insert a file mention into the chat editor (e.g. from sidebar drag). */
	insertFileMention?: (name: string, path: string) => void;
};

export type FileContext = {
	path: string;
	filename: string;
	/** When true the path refers to a directory rather than a file. */
	isDirectory?: boolean;
	tableSelection?: TableSelectionContext;
};

/** A message waiting to be sent after the current agent run finishes. */
/** Consecutive idle room polls (3s apart) required before releasing a queued group message. */
const GROUP_QUEUE_IDLE_POLLS = 2;
const NO_SUBAGENTS = initialSubagents();
const noop = () => {};
const NO_DOCK_CALLBACKS = { onApproval: noop, onClarify: noop, onSubagentTail: noop, onSubagentSteer: noop, onSubagentInterrupt: noop, onRetry: noop };

type QueuedMessage = {
	id: string;
	text: string;
	html: string;
	mentionedFiles: Array<{ name: string; path: string }>;
	attachedFiles: AttachedFile[];
	createdAt: number;
};

export type SubagentSpawnInfo = {
	childSessionKey: string;
	runId: string;
	task: string;
	label?: string;
	parentSessionId: string;
	status?: "running" | "completed" | "error";
};

export function ChatPanelTerminalButton({
	onToggleTerminal,
	open,
}: {
	onToggleTerminal: () => void;
	open: boolean;
}) {
	return (
		<button
			type="button"
			onClick={onToggleTerminal}
			className="flex items-center p-1.5 rounded-lg cursor-pointer transition-colors"
			style={{
				color: open ? "var(--color-text)" : "var(--color-text-muted)",
				background: open ? "var(--color-surface-hover)" : "transparent",
			}}
			title={open ? "Close terminal (Cmd/Ctrl+J)" : "Open terminal (Cmd/Ctrl+J)"}
			aria-label={open ? "Close terminal" : "Open terminal"}
			aria-pressed={open}
			onMouseEnter={(e) => { (e.currentTarget as HTMLElement).style.background = "var(--color-surface-hover)"; }}
			onMouseLeave={(e) => { (e.currentTarget as HTMLElement).style.background = open ? "var(--color-surface-hover)" : "transparent"; }}
		>
			<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
				<polyline points="4 17 10 11 4 5" />
				<line x1="12" y1="19" x2="20" y2="19" />
			</svg>
		</button>
	);
}

type ChatPanelProps = {
  /** Backend discovery is pending. Keep the draft editable, but never submit. */
  initializing?: boolean;
  /** Native backend is ready but the user has not chosen an agent/chat yet. */
  conversationUnselected?: boolean;
  onChooseConversation?: () => void;
  onDraftChange?: (hasContent: boolean) => void;
  /** Immutable native Hermes identity; never resolved through the workspace filter. */
  nativeConversationKey?: string;
  nativeTransport?: "gateway" | "sse";
  onBranched?: (conversation: HermesConversation) => void;
  /** Permissions from the conversation list, used until the chat's own detail or snapshot arrives. Missing grants nothing. */
  nativeAccess?: ConversationAccess;
  /** The server withdrew access to this conversation; its transcript and caches here are already purged. */
  onAccessRevoked?: (key: string) => void;
	/** When set, scopes sessions to this file and prepends content as context. */
	fileContext?: FileContext;
	/** Compact mode for workspace sidebar (smaller UI, built-in session tabs). */
	compact?: boolean;
	/** Override the header title when a session is active (e.g. show the session's actual title). */
	sessionTitle?: string;
	/** Session ID to auto-load on mount (for non-file panels that remount after navigation). */
	initialSessionId?: string;
	/** Called when file content may have changed after agent edits. */
	onFileChanged?: (newContent: string) => void;
	/** Called when active session changes (for external sidebar highlighting). */
	onActiveSessionChange?: (sessionId: string | null) => void;
	/** Called when session list needs refresh (for external sidebar). */
	onSessionsChange?: () => void;
	/** Called when the agent spawns a subagent. */
	onSubagentSpawned?: (info: SubagentSpawnInfo) => void;
	/** Called when user clicks a subagent card in the chat to view its output. */
	onSubagentClick?: (task: string) => void;
	/** Called when user clicks an inline file path in chat output. */
	onFilePathClick?: (path: string, options?: { title?: string }) => Promise<boolean | void> | boolean | void;
	/** Called when user deletes the current session (e.g. from header menu). */
	onDeleteSession?: (sessionId: string) => void;
	/** Called when user renames the current session. */
	onRenameSession?: (sessionId: string, newTitle: string) => void;
	/** Subagent mode: when set, connects to an existing subagent session via its gateway session key. */
	sessionKey?: string;
	/** The subagent task description (shown as the first user message in subagent mode). */
	subagentTask?: string;
	/** Display label for the subagent header. */
	subagentLabel?: string;
	/** Back button handler (subagent mode only). */
	onBack?: () => void;
	/** Hide the header action buttons (when they're rendered elsewhere, e.g. tab bar). */
	hideHeaderActions?: boolean;
	/** Optional content rendered at the start of the chat header bar (e.g. layout toggles). */
	headerLeftSlot?: React.ReactNode;
	/** Marks the chat in the header, e.g. a "Group" tag with participant avatars. */
	headerBadge?: React.ReactNode;
	/** Optional content rendered at the end of the chat header bar (e.g. layout toggles). */
	headerRightSlot?: React.ReactNode;
	/** Called whenever the panel's runtime state changes. */
	onRuntimeStateChange?: (state: ChatPanelRuntimeState) => void;
	/** Called when the conversation advances and the hosting tab should persist. */
	onConversationActivity?: () => void;
	/** Open the Cloud settings surface using the parent workspace navigation flow. */
	onOpenCloudSettings?: () => void;
	/** Gateway session key for channel sessions (telegram, discord, etc.). */
	gatewaySessionKey?: string;
	/** Gateway session UUID for loading transcripts. */
	gatewaySessionId?: string;
	/** Channel identifier for the gateway session (e.g. "telegram"). */
	gatewayChannel?: string;
	/** Whether this panel's tab is currently visible/active. Used to focus the editor on tab switch. */
	visible?: boolean;
	/** Client-side search function for instant @ mention results. */
	searchFn?: (query: string, limit?: number) => import("@/lib/search-index").SearchIndexItem[];

	// ── Chat history dropdown (header Clock icon) ──
	/** All native chat sessions (used by the header's chat-history dropdown). */
	historySessions?: WebSession[];
	/** Sessions currently streaming, to show a spinner in the dropdown. */
	historyStreamingSessionIds?: Set<string>;
	/** Subagent info to show nested under their parent session in the dropdown. */
	historySubagents?: SidebarSubagentInfo[];
	/** Currently active subagent key, for highlighting in the dropdown. */
	historyActiveSubagentKey?: string | null;
	/** Whether the parent is still loading the initial session list. */
	historyLoading?: boolean;
	/** Gateway/channel sessions (telegram, discord, etc.) to merge into the dropdown. */
	historyGatewaySessions?: SidebarGatewaySession[];
	/** Currently active gateway session key, for highlighting. */
	historyActiveGatewaySessionKey?: string | null;
	/** Open the given session in this chat panel's tab area. */
	onSelectHistorySession?: (sessionId: string) => void;
	/** Start a brand new (blank) chat tab. */
	onNewChatSession?: () => void;
	/** Toggle the workspace terminal drawer from the persistent chat header. */
	onToggleTerminal?: () => void;
	/** Whether the workspace terminal drawer is currently open. */
	terminalOpen?: boolean;
	/** Open a subagent (child) session by its session key. */
	onSelectHistorySubagent?: (sessionKey: string) => void;
	/** Open a gateway/channel session by its key + id. */
	onSelectHistoryGatewaySession?: (sessionKey: string, sessionId: string) => void;
	/** Rename a session (used by double-click & context menu in the dropdown). */
	onRenameHistorySession?: (sessionId: string, newTitle: string) => void;
	/** Delete a session from the dropdown. */
	onDeleteHistorySession?: (sessionId: string) => void;
	/** Stop a running session from the dropdown. */
	onStopHistorySession?: (sessionId: string) => void;
	/** Stop a running subagent from the dropdown. */
	onStopHistorySubagent?: (sessionKey: string) => void;
};

export const ChatPanel = forwardRef<ChatPanelHandle, ChatPanelProps>(
	function ChatPanelInner(
		{
			fileContext,
			initializing = false,
			conversationUnselected = false,
			onChooseConversation,
			onDraftChange,
			compact,
			sessionTitle,
			initialSessionId,
			nativeConversationKey,
			nativeTransport,
			onBranched,
			nativeAccess,
			onAccessRevoked,
			onFileChanged,
			onActiveSessionChange,
			onSessionsChange,
			onSubagentSpawned,
			onSubagentClick,
			onFilePathClick,
			onDeleteSession,
			onRenameSession: _onRenameSession,
			sessionKey: subagentSessionKey,
			subagentTask,
			subagentLabel,
			onBack,
			hideHeaderActions,
			headerLeftSlot,
			headerBadge,
			headerRightSlot,
			onRuntimeStateChange,
			onConversationActivity,
			gatewaySessionKey,
			gatewaySessionId,
			gatewayChannel: _gatewayChannel,
			visible,
			searchFn,
			onNewChatSession,
			onToggleTerminal,
			terminalOpen = false,
		},
		ref,
	) {
		// Solo Hermes chats show their agent's avatar before the title; groups carry their own badge.
		const agentProfile = useMemo(() => {
			if (!nativeConversationKey) return null;
			try {
				const identity = parseConversationKey(nativeConversationKey);
				return identity.kind === "solo" ? identity.profile : null;
			} catch { return null; }
		}, [nativeConversationKey]);
		const isSubagentMode = !!subagentSessionKey;
		const isGatewayMode = !!gatewaySessionKey;
		const editorRef = useRef<ChatEditorHandle>(null);
		const [editorEmpty, setEditorEmpty] = useState(true);
		const [currentSessionId, setCurrentSessionId] = useState<
			string | null
		>(null);
		// A panel opened on an existing session starts in the loading state so the home screen never flashes.
		const [loadingSession, setLoadingSession] = useState(() => !!initialSessionId && !subagentSessionKey && !gatewaySessionKey);

		// ── Attachment state ──
		const [attachedFiles, setAttachedFiles] = useState<
			AttachedFile[]
		>([]);
		const fileInputRef = useRef<HTMLInputElement>(null);

		const [mounted, setMounted] = useState(false);
		useEffect(() => { setMounted(true); }, []);

		useEffect(() => {
			if (visible === false) {return;}
			const timer = setTimeout(() => {
				editorRef.current?.focus();
			}, 150);
			return () => clearTimeout(timer);
		}, [visible]);

		// ── Reconnection state ──
		const [isReconnecting, setIsReconnecting] = useState(false);
		const reconnectAbortRef = useRef<AbortController | null>(null);

		// ── Stream-level error (empty response detection) ──
		const [streamError, setStreamError] = useState<string | null>(null);
		const [attachmentError, setAttachmentError] = useState<string | null>(null);
		const attachmentScope = nativeConversationKey ?? subagentSessionKey ?? gatewaySessionKey ?? currentSessionId ?? initialSessionId ?? "new";
		const attachmentScopeRef = useRef(0);
		const attachmentAttemptRef = useRef(0);
		useLayoutEffect(() => {
			setAttachmentError(null);
			// Leave completed attachments and the text draft alone. Pending uploads
			// belong to the old conversation and must not land in the new one.
			setAttachedFiles(prev => prev.filter(file => {
				if (!file.uploading) return true;
				if (file.localUrl) URL.revokeObjectURL(file.localUrl);
				return false;
			}));
			return () => { attachmentScopeRef.current++; attachmentAttemptRef.current++; };
		}, [attachmentScope]);
		const dismissAttachmentError = useCallback(() => {
			attachmentAttemptRef.current++;
			setAttachmentError(null);
		}, []);

		// Track persisted messages to avoid double-saves
		const savedMessageIdsRef = useRef<Set<string>>(new Set());
		// Set when /new or + triggers a new session
		const newSessionPendingRef = useRef(false);
		// v3: track the last file context path we injected into a message so that when
		// the user opens a different file on the right panel and sends a new message,
		// the agent is re-informed about the current context.
		const lastAnnouncedFilePathRef = useRef<string | null>(null);

		// ── Rich HTML for user messages (keyed by message ID or text fallback) ──
		const userHtmlMapRef = useRef(new Map<string, string>());
		const pendingHtmlRef = useRef<string | null>(null);

		// Workspace context to send with the next /api/chat POST. Set by
		// handleEditorSubmit just before it calls sendMessage; read once and
		// cleared by the transport body callback below. Sending it as a
		// structured field (instead of baking prefixes into the user message)
		// keeps persisted user text — and the chat title — clean.
		const pendingWorkspaceContextRef = useRef<WorkspaceContext | null>(null);

		// ── Message queue (messages to send after current run completes) ──
		const [queuedMessages, setQueuedMessages] = useState<QueuedMessage[]>([]);
		// Ref mirror of queuedMessages, so callbacks that close over state
		// (like handleEditorSubmit) can read the latest value without
		// adding it as a useCallback dep and invalidating memoisation.
		const queuedMessagesRef = useRef<QueuedMessage[]>([]);
		useEffect(() => { queuedMessagesRef.current = queuedMessages; }, [queuedMessages]);
		// Ref to handleStop for the same reason — used by the interrupt
		// path when the user hits enter while streaming with a queued backlog.
		const handleStopRef = useRef<(() => Promise<void>) | null>(null);
		// Ref to the LATEST handleEditorSubmit so the async interrupt path
		// calls the current version (with up-to-date isStreaming etc.) rather
		// than a stale useCallback closure.
		const handleEditorSubmitRef = useRef<
			| ((
					text: string,
					mentionedFiles: Array<{ name: string; path: string }>,
					html: string,
					overrideAttachments?: AttachedFile[],
			  ) => Promise<void>)
			| null
		>(null);
		// Live mirror of isStreaming so the interrupt loop can poll for the
		// "ready" transition without re-renders.
		const isStreamingRef = useRef(false);
		const [rawView, _setRawView] = useState(false);
		const [cloudState, setCloudState] = useState<ChatCloudState | null>(null);
		// ── Hero state (new chat screen) ──
		const greeting = "What can I help with?";

		// Optimistic user message + pre-created session ref are declared
		// AFTER the `useChat` hook below (where `messages` is defined).

		const handlePromptClick = useCallback((prompt: string) => {
			editorRef.current?.setText(prompt);
			setEditorEmpty(false);
		}, []);

		const handleVoiceTranscript = useCallback((text: string) => {
			editorRef.current?.appendText(text);
			setEditorEmpty(false);
		}, []);

		const filePath = fileContext?.path ?? null;

		// ── Ref-based session ID for transport ──
		const sessionIdRef = useRef<string | null>(null);
		useEffect(() => {
			sessionIdRef.current = currentSessionId;
		}, [currentSessionId]);

		const subagentSessionKeyRef = useRef(subagentSessionKey);
		useEffect(() => {
			subagentSessionKeyRef.current = subagentSessionKey;
		}, [subagentSessionKey]);

		// ── Transport (per-instance) ──
		const transport = useMemo(
			() =>
				new DefaultChatTransport({
					api: "/api/chat",
					body: () => {
						const extra: Record<string, unknown> = {};
						const sk = subagentSessionKeyRef.current;
						if (sk) {extra.sessionKey = sk;}
						const sid = sessionIdRef.current;
						if (sid) {extra.sessionId = sid;}
            if (nativeConversationKey) {
              const identity = parseConversationKey(nativeConversationKey);
              extra.sessionId = identity.id;
              extra.hermesProfile = identity.profile;
            }
						if (pendingHtmlRef.current) {
							extra.userHtml = pendingHtmlRef.current;
							pendingHtmlRef.current = null;
						}
						if (pendingWorkspaceContextRef.current) {
							extra.workspaceContext = pendingWorkspaceContextRef.current;
							pendingWorkspaceContextRef.current = null;
						}
					return extra;
				},
				prepareSendMessagesRequest: ({ messages: allMessages, body }) => {
					// Only send the last user message to avoid 413 from nginx
					// when the full conversation history (with tool-call parts)
					// exceeds the body size limit. The server manages conversation
					// state via sessionId/sessionKey and only needs the latest turn.
					const lastUserMsg = allMessages.filter(m => m.role === "user").pop();
					return {
						body: {
							...body,
							messages: lastUserMsg ? [lastUserMsg] : [],
							hasAssistantHistory: allMessages.some(m => m.role === "assistant"),
						},
					};
				},
			}),
		[nativeConversationKey],
	);

		const { messages, sendMessage, status, stop, error, setMessages } =
			useChat({ transport });

		// Optimistic user message: when the user submits while in the hero
		// state, we show their message immediately even before createSession
		// or sendMessage resolve. Cleared once real messages appear.
		const [optimisticUserText, setOptimisticUserText] = useState<string | null>(null);
		useEffect(() => {
			if (messages.length > 0 && optimisticUserText !== null) {
				setOptimisticUserText(null);
			}
		}, [messages.length, optimisticUserText]);

		// Sessions are now created lazily on the first submit (see
		// handleEditorSubmit). The previous "warmup on hero mount" path
		// produced empty session rows in the sidebar whenever the user
		// opened a +/new chat and then navigated away without typing.

		// ── Group chats: same panel, but history and sends go through the room log ──
		const groupKey = useMemo(() => {
			if (!nativeConversationKey) return undefined;
			try { return parseConversationKey(nativeConversationKey).kind === "group" ? nativeConversationKey : undefined; } catch { return undefined; }
		}, [nativeConversationKey]);
		const nativeGateway = nativeTransport === "gateway" && !!nativeConversationKey && !groupKey;
		const revokedHandler = useRef<(key: string) => void>(() => {});
		const [currentUser, setCurrentUser] = useState<{ name: string; email?: string } | undefined>();
		useEffect(() => {
			let active = true;
			void fetch("/api/auth/me", { cache: "no-store" })
				.then((r) => (r.ok ? (r.json() as Promise<{ user?: { displayName?: string; email?: string } }>) : null))
				.then((p) => { if (active && p?.user) { setCurrentUser({ name: p.user.displayName || p.user.email || "", email: p.user.email }); } })
				.catch(() => undefined);
			return () => { active = false; };
		}, []);
		const nativeChat = useNativeHermesChat({ conversationKey: nativeConversationKey, enabled: nativeGateway && visible !== false, onRevoked: (key) => revokedHandler.current(key) });
		/** Group and solo-SSE chats learn their permissions from the conversation detail; gateway chats from the snapshot. */
		const [detailAccess, setDetailAccess] = useState<{ key: string; access: ConversationAccess | null } | null>(null);
		const [revokedKey, setRevokedKey] = useState<string | null>(null);
		const revokedKeyRef = useRef<string | null>(null);
		const accessRevoked = !!nativeConversationKey && revokedKey === nativeConversationKey;
		const conversationAccess = !nativeConversationKey || accessRevoked ? null
			: nativeGateway ? nativeChat.access
			: detailAccess?.key === nativeConversationKey ? detailAccess.access
			: parseConversationAccess(nativeAccess);
		// Drafts and legacy sessions have no server permissions; every native chat needs a verified grant for each action.
		const canWrite = !nativeConversationKey || conversationAccess?.canWrite === true;
		const canApprove = !nativeConversationKey || conversationAccess?.canApprove === true;
		const canDelete = !nativeConversationKey || conversationAccess?.canDelete === true;
		const canDerive = conversationAccess?.canShare === true;
		const viewOnly = !!nativeConversationKey && !accessRevoked && !!conversationAccess && !conversationAccess.canWrite;
		const pendingNativeRequest = nativeGateway && nativeChat.state.pendingRequests.length > 0;
		const clarificationOpen = nativeGateway && nativeChat.state.pendingRequests.some(request => request.kind === "clarify");
		const [composerText, setComposerText] = useState("");
		const [slashBusy, setSlashBusy] = useState(false);
		// A rewrite command typed mid-reply waits here and runs when the reply finishes.
		const [deferredSlash, setDeferredSlash] = useState<string | null>(null);
		// Transient command feedback: one small line above the input. Successful output goes to the transcript.
		const [commandStatus, setCommandStatus] = useState<{ text: string; tone: "info" | "error" | "pending" } | null>(null);
		useEffect(() => {
			if (!commandStatus || commandStatus.tone === "pending") return;
			const timer = setTimeout(() => setCommandStatus(null), 8000);
			return () => clearTimeout(timer);
		}, [commandStatus]);
		// Cover the render before identity/hydration effects and all imperative callers.
		const submissionUnavailable = initializing || conversationUnselected || loadingSession || slashBusy || pendingNativeRequest || accessRevoked || !canWrite ||
			attachedFiles.some(file => file.uploading) ||
			(nativeGateway && (nativeChat.state.hydrating || nativeChat.state.key !== nativeConversationKey ||
				nativeChat.connection !== "connected" || !!nativeChat.readOnly)) ||
			(!!initialSessionId && !nativeGateway && currentSessionId !== initialSessionId);
		const submissionUnavailableRef = useRef(submissionUnavailable);
		submissionUnavailableRef.current = submissionUnavailable;
		const panelRef = useRef<HTMLDivElement>(null);
		useEffect(() => {
			const viewport = window.visualViewport;
			if (!viewport) return;
			const resize = () => {
				// Do not treat pinch zoom as keyboard resizing.
				if (viewport.scale === 1) panelRef.current?.style.setProperty("--chat-visible-height", `${viewport.height}px`);
			};
			resize();
			viewport.addEventListener("resize", resize);
			return () => viewport.removeEventListener("resize", resize);
		}, []);
		const latestNativeSubmission = nativeChat.state.optimistic.at(-1)?.clientId;
		useEffect(() => { if (latestNativeSubmission) { setDeferredSlash(null); setCommandStatus(null); } }, [latestNativeSubmission]);
		const slashKey = useRef(nativeConversationKey);
		slashKey.current = nativeConversationKey;
		useEffect(() => {
			setDeferredSlash(null);
			setCommandStatus(null);
			setSlashBusy(false);
		}, [nativeConversationKey]);
		const runSlash = useCallback(async (command: string, auto = false) => {
			if (submissionUnavailableRef.current || !nativeGateway) { return; }
			const key = nativeConversationKey;
			setSlashBusy(true);
			setCommandStatus(null);
			editorRef.current?.clear();
			try {
				if (!slashVisible(command)) { throw new Error("This command is only available in the terminal interface."); }
				if (slashNeedsIdleSession(command) && nativeChat.state.busy) {
					setDeferredSlash(command.trim());
					setCommandStatus({ tone: "pending", text: `${command.trim().split(/\s+/)[0]} queued until the reply finishes` });
					return;
				}
				const action = routeSlashResult(await nativeChat.executeSlash(command));
				if (slashKey.current !== key) { return; }
				if (action.type === "output" && isBusyRefusal(action.text) && slashNeedsIdleSession(command)) {
					// One automatic retry only: a refusal after it means Hermes disagrees about being idle.
					if (auto) { setCommandStatus({ tone: "error", text: `${command.trim().split(/\s+/)[0]}: Hermes still reports the session as busy. Run it again when the reply has finished.` }); return; }
					setDeferredSlash(command.trim());
					setCommandStatus({ tone: "pending", text: `${command.trim().split(/\s+/)[0]} queued until the reply finishes` });
					return;
				}
				if (action.type === "conversation") { onBranched?.(action.conversation); }
				else if (action.type === "prefill") {
					editorRef.current?.setText(action.text);
					if (action.notice) setCommandStatus({ tone: "info", text: action.notice });
				} else if (action.type === "send") {
					onConversationActivity?.();
					if (action.notice && !/^\/goal\b/i.test(command.trim())) setCommandStatus({ tone: "info", text: action.notice });
					await nativeChat.send({ text: action.text });
				} else { nativeChat.addNotice(slashNotice(command, action.text)); }
			} catch (cause) {
				if (slashKey.current === key) { setCommandStatus({ tone: "error", text: `${command.trim().split(/\s+/)[0]}: ${cause instanceof Error ? cause.message : String(cause)}` }); }
			} finally {
				if (slashKey.current === key) { setSlashBusy(false); }
			}
		}, [nativeGateway, nativeConversationKey, deferredSlash, nativeChat.addNotice, nativeChat.executeSlash, nativeChat.send, nativeChat.readOnly, nativeChat.state.busy, nativeChat.connection, slashBusy, pendingNativeRequest, onBranched, onConversationActivity]);
		useEffect(() => {
			if (deferredSlash && !nativeChat.state.busy && !submissionUnavailable) {
				const command = deferredSlash;
				setDeferredSlash(null);
				void runSlash(command, true);
			}
		}, [deferredSlash, nativeChat.state.busy, submissionUnavailable, runSlash]);
		const [clarifyComposerTarget, setClarifyComposerTarget] = useState<HTMLDivElement | null>(null);
		const pendingRequestRef = useRef(pendingNativeRequest);
		pendingRequestRef.current = pendingNativeRequest;

		const groupCursorRef = useRef(0);
		// Client ids of group messages shown before the room log confirmed them.
		const optimisticGroupIds = useRef(new Set<string>());
		const [groupWorking, setGroupWorking] = useState(false);
		const [groupSending, setGroupSending] = useState(false);
		/** Consecutive successful room polls reporting idle; a hung or failed poll never advances it. */
		const [groupIdlePolls, setGroupIdlePolls] = useState(0);
		/** The queued message being released now; it must not re-queue behind the rest, and returns to the head on failure. */
		const groupReleaseRef = useRef<QueuedMessage | null>(null);
		/** Set after a failed release so a broken room is not re-posted every few seconds; the next own send clears it. */
		const groupReleasePausedRef = useRef(false);
        const [groupWork, setGroupWork] = useState<{ roster: HermesParticipant[]; driver?: RoomDriver; settled: GroupSettlement[]; lastUser?: string }>({ roster: [], settled: [] });
        const updateGroupWork = useCallback((data: GroupDetail) => {
            setGroupWork(previous => ({ roster: data.conversation?.participants ?? previous.roster, driver: data.driver, lastUser: data.messages?.filter(m => m.role === 'user').at(-1)?.id ?? previous.lastUser,
                settled: [...new Map([...previous.settled, ...(data.settled ?? []), ...(data.messages ?? []).filter(m => m.role === "assistant" && m.memberId).map(m => ({ memberId: m.memberId, createdAt: m.createdAt }))].sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0)).map(s => [s.memberId, s])).values()] }));
        }, []);
        useEffect(() => { setGroupWork({ roster: [], settled: [] }); setGroupWorking(false); setGroupIdlePolls(0); groupReleasePausedRef.current = false; }, [groupKey]);
		const [groupAgents, setGroupAgents] = useState<{ handle: string; name: string; profile: string }[]>([]);
		useEffect(() => setGroupAgents([]), [groupKey]);
		/** Drops everything this panel holds for a conversation whose access was withdrawn, and blocks late responses from restoring it. */
		const purgeConversation = useCallback((key: string) => {
			revokedKeyRef.current = key;
			setRevokedKey(key); setDetailAccess(null);
			setMessages([]); setQueuedMessages([]); setStreamError(null);
			userHtmlMapRef.current.clear(); optimisticGroupIds.current.clear(); savedMessageIdsRef.current.clear();
			groupCursorRef.current = 0; groupReleaseRef.current = null; groupReleasePausedRef.current = false;
			setGroupWork({ roster: [], settled: [] }); setGroupAgents([]); setGroupWorking(false); setGroupIdlePolls(0);
			onAccessRevoked?.(key);
		}, [setMessages, onAccessRevoked]);
		revokedHandler.current = purgeConversation;
		const applyGroupDetail = useCallback((data: GroupDetail) => {
			if (!groupKey || revokedKeyRef.current === groupKey) return;
			const access = parseConversationAccess(data.conversation?.access);
			setDetailAccess((prev) => prev?.key === groupKey && JSON.stringify(prev.access) === JSON.stringify(access) ? prev : { key: groupKey, access });
            updateGroupWork(data);
			const roster = (data.conversation?.participants ?? []).filter((p) => p.handle).map((p) => ({ handle: p.handle!, name: p.name || p.handle!, profile: p.profile }));
			if (roster.length) setGroupAgents((prev) => prev.length === roster.length && prev.every((a, i) => a.handle === roster[i].handle && a.name === roster[i].name) ? prev : roster);
			if (typeof data.cursor === "number") groupCursorRef.current = Math.max(groupCursorRef.current, data.cursor);
			setGroupWorking(data.conversation?.working === true);
			setGroupIdlePolls((count) => data.conversation?.working === true ? 0 : count + 1);
			const incoming = data.messages ?? [];
			if (!incoming.length) return;
			setMessages((prev) => {
				const have = new Set(prev.map((m) => m.id));
				// Hermes re-keys my message into its own `user:<hash>` id, so the optimistic row never matches by id.
				// Swap the first still-optimistic row with the same text for the server row instead of appending a twin.
				const rows = [...prev];
				const fresh = incoming.filter((m) => {
					if (have.has(m.id)) return false;
					if (m.role !== "user") return true;
					const text = m.text ?? m.content ?? "";
					const index = rows.findIndex((row) => optimisticGroupIds.current.has(row.id) && row.role === "user" && row.parts.some((part) => part.type === "text" && part.text === text));
					if (index < 0) return true;
					optimisticGroupIds.current.delete(rows[index].id);
					rows[index] = { ...rows[index], id: m.id };
					return false;
				});
				const added = fresh.map((m) => ({
					id: m.id,
					role: m.role,
					parts: [{ type: "text" as const, text: m.text ?? m.content ?? "" }] as UIMessage["parts"],
					...(m.profile ? { metadata: { profile: m.profile, name: m.name, memberId: m.memberId, turnId: m.turnId } } : {}),
				}));
				return added.length ? [...rows, ...added] : rows.some((row, i) => row !== prev[i]) ? rows : prev;
			});
		}, [setMessages, updateGroupWork, groupKey]);
		useEffect(() => {
			// Only the visible tab polls its room; hidden tabs catch up from since_seq when shown.
			if (!groupKey || accessRevoked || loadingSession || !currentSessionId || visible === false) return;
			let alive = true;
			const poll = async () => {
				try {
					const res = await fetch(`/api/hermes/conversations/${encodeURIComponent(groupKey)}?since_seq=${groupCursorRef.current}`);
					if (!alive) return;
					if (res.status === 404) {
						if ((await res.json().catch(() => ({}))).error === "not_found" && alive) purgeConversation(groupKey);
						return;
					}
					if (!res.ok) return;
					const data = await res.json();
					if (alive) applyGroupDetail(data);
				} catch { /* The next tick retries. */ }
			};
			const stop = startVisiblePoll(poll, { everyMs: 3000 });
			return () => { alive = false; stop(); };
		}, [groupKey, accessRevoked, loadingSession, currentSessionId, visible, applyGroupDetail, purgeConversation]);

		const isStreaming = nativeGateway ? nativeChat.active :
			status === "streaming" ||
			status === "submitted" ||
			isReconnecting ||
			groupWorking ||
			groupSending;
		const runtimeStatus = nativeGateway ? (nativeChat.active ? "streaming" : "ready") : status;
		useEffect(() => { isStreamingRef.current = isStreaming; }, [isStreaming]);
		useAgentNotifications({ active: nativeGateway && nativeChat.active, messages: nativeChat.state.messages, conversationKey: nativeConversationKey, title: sessionTitle, profile: agentProfile, subagentsRunning: nativeChat.state.subagents.items.some((item) => item.status === "queued" || item.status === "running") });

		// Keep cloud catalog + primary model in sync (hero, session switches, and after
		// completed turns — agent tools may change agents.defaults.model.primary).
		useEffect(() => {
			if (runtimeStatus !== "ready") {
				return;
			}
			let cancelled = false;
			const controller = new AbortController();
			void (async () => {
				try {
					const res = await fetch("/api/settings/cloud", {
						cache: "no-store",
						signal: controller.signal,
					});
					if (!res.ok) {
						return;
					}
					const raw = await res.json();
					const next = normalizeChatCloudState(raw);
					if (!cancelled && next) {
						setCloudState(next);
					}
				} catch {
					// Best-effort only; the chat should work even if cloud state is unavailable.
				}
			})();
			return () => {
				cancelled = true;
				controller.abort();
			};
		}, [runtimeStatus, currentSessionId]);

		// The transcribe route uses ElevenLabs when configured, else the local Parakeet service.
		const preferServerVoiceInput = true;
		const voicePlaybackEnabled = Boolean(
			cloudState?.status === "valid" && cloudState.elevenLabsEnabled,
		);

		const onRuntimeStateChangeRef = useRef(onRuntimeStateChange);
		onRuntimeStateChangeRef.current = onRuntimeStateChange;

		useEffect(() => {
			onRuntimeStateChangeRef.current?.({
				sessionId: nativeGateway ? nativeConversationKey! : currentSessionId,
				sessionKey: subagentSessionKey ?? null,
				isStreaming,
				awaiting: nativeGateway ? nativeChat.state.pendingRequests.length > 0 : undefined,
				background: nativeGateway ? nativeChat.background : undefined,
				status: runtimeStatus,
				isReconnecting: nativeGateway ? nativeChat.connection !== "connected" : isReconnecting,
				loadingSession,
			});
		}, [
			currentSessionId,
			subagentSessionKey,
			isStreaming,
			status,
			isReconnecting,
			loadingSession,
			nativeGateway,
			nativeConversationKey,
			nativeChat.state.pendingRequests.length,
			nativeChat.background,
			runtimeStatus,
			nativeChat.connection,
		]);

		// Stream stall detection: if we stay in "submitted" (no first
		// token received) for too long, surface an error and reset.
		const stallTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
		useEffect(() => {
			if (nativeGateway) return;
			if (stallTimerRef.current) {
				clearTimeout(stallTimerRef.current);
				stallTimerRef.current = null;
			}
			if (status === "submitted") {
				stallTimerRef.current = setTimeout(() => {
					stallTimerRef.current = null;
					if (status === "submitted") {
						setStreamError("Request timed out — no response from agent. Try again or check the gateway.");
						void stop();
					}
				}, 90_000);
			}
			return () => {
				if (stallTimerRef.current) {
					clearTimeout(stallTimerRef.current);
					stallTimerRef.current = null;
				}
			};
		}, [status, stop, nativeGateway]);

		// ── Stick-to-bottom scroll logic ──
		//
		// Fundamental principle: the only thing that should ever move the user
		// away from the bottom is a user-initiated scroll gesture. Anything
		// else (new messages, lazy-loaded components, async font/highlight
		// hydration, status-row toggles, cloud-state fetches, image loads)
		// is layout drift and should never visibly shift content under the
		// user's cursor when they are at the bottom.
		//
		// Implementation:
		//   1. `wantsToBePinnedRef` is the single source of truth for intent.
		//      It flips only on user input gestures, never on programmatic
		//      or layout-induced scroll events.
		//   2. A ResizeObserver on the scroll container + its content re-pins
		//      to the bottom on *every* size change, so async layout updates
		//      (ReportCard, voice button mount, web fonts, etc.) never leave
		//      the user stranded above the last message.
		//   3. The legacy messages-changed effect is preserved so token-by-
		//      token streaming feels smooth even before ResizeObserver fires.
		const scrollContainerRef = useRef<HTMLDivElement>(null);
		const composerPositionRef = useRef<HTMLDivElement>(null);
		const wantsToBePinnedRef = useRef(true);
		const isUserScrollingRef = useRef(false);
		const userScrollResetTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
		const repinRafRef = useRef(0);
		const repinAfterUserScrollRef = useRef(false);
		const [showScrollButton, setShowScrollButton] = useState(false);

		const scrollToBottom = useCallback((behavior: ScrollBehavior = "smooth") => {
			const el = scrollContainerRef.current;
			if (!el) {return;}
			wantsToBePinnedRef.current = true;
			setShowScrollButton(false);
			scrollChatToBottom(el, behavior);
		}, []);

		// Track user-initiated input so we can tell user scrolls apart from
		// layout-induced scrolls (clamping when content shrinks, our own
		// programmatic re-pins, etc.). Only user-initiated scrolls update
		// `wantsToBePinnedRef`.
		useEffect(() => {
			const el = scrollContainerRef.current;
			if (!el) {return;}

			const markUserScrolling = () => {
				isUserScrollingRef.current = true;
				if (userScrollResetTimerRef.current) {
					clearTimeout(userScrollResetTimerRef.current);
				}
				userScrollResetTimerRef.current = setTimeout(() => {
					isUserScrollingRef.current = false;
					if (!repinAfterUserScrollRef.current) {return;}
					repinAfterUserScrollRef.current = false;
					const elInner = scrollContainerRef.current;
					if (!elInner || !wantsToBePinnedRef.current) {return;}
					scrollChatToBottom(elInner, "auto");
				}, 200);
			};

			const onScroll = () => {
				if (!isUserScrollingRef.current) {return;}
				const away = isChatScrolledAwayFromBottom(el);
				wantsToBePinnedRef.current = !away;
				setShowScrollButton(away);
			};

			el.addEventListener("wheel", markUserScrolling, { passive: true });
			el.addEventListener("touchstart", markUserScrolling, { passive: true });
			el.addEventListener("touchmove", markUserScrolling, { passive: true });
			el.addEventListener("pointerdown", markUserScrolling, { passive: true });
			el.addEventListener("keydown", markUserScrolling);
			el.addEventListener("scroll", onScroll, { passive: true });

			return () => {
				repinAfterUserScrollRef.current = false;
				if (userScrollResetTimerRef.current) {
					clearTimeout(userScrollResetTimerRef.current);
				}
				el.removeEventListener("wheel", markUserScrolling);
				el.removeEventListener("touchstart", markUserScrolling);
				el.removeEventListener("touchmove", markUserScrolling);
				el.removeEventListener("pointerdown", markUserScrolling);
				el.removeEventListener("keydown", markUserScrolling);
				el.removeEventListener("scroll", onScroll);
			};
		}, []);

		// Re-pin to bottom whenever content size changes for *any* reason
		// (the key fix). Coalesced via rAF so a burst of layout updates
		// produces a single scroll write per frame.
		useEffect(() => {
			const el = scrollContainerRef.current;
			if (!el) {return;}

			const repinIfNeeded = () => {
				// Measure the entire floating stack, including dock panels and outer
				// padding. Phone layouts override this inset because it is in flex flow.
				const composer = composerPositionRef.current;
				if (composer) {
					el.style.setProperty("--chat-composer-height", `${composer.getBoundingClientRect().height}px`);
				}
				if (repinRafRef.current) {return;}
				repinRafRef.current = requestAnimationFrame(() => {
					repinRafRef.current = 0;
					const elInner = scrollContainerRef.current;
					if (!elInner) {return;}
					if (!wantsToBePinnedRef.current) {return;}
					if (isUserScrollingRef.current) {
						repinAfterUserScrollRef.current = true;
						return;
					}
					scrollChatToBottom(elInner, "auto");
				});
			};

			const ro = new ResizeObserver(repinIfNeeded);
			ro.observe(el);
			if (composerPositionRef.current) {
				ro.observe(composerPositionRef.current, { box: "border-box" });
			}
			repinIfNeeded();
			const content = el.firstElementChild;
			if (content instanceof HTMLElement) {ro.observe(content);}

			return () => {
				if (repinRafRef.current) {
					cancelAnimationFrame(repinRafRef.current);
					repinRafRef.current = 0;
				}
				ro.disconnect();
			};
		}, []);

		// Re-pin on new messages too — keeps token-by-token streaming smooth
		// before the ResizeObserver pass arrives.
		useEffect(() => {
			if (!wantsToBePinnedRef.current) {return;}
			if (repinRafRef.current) {return;}
			repinRafRef.current = requestAnimationFrame(() => {
				repinRafRef.current = 0;
				scrollToBottom("auto");
			});
		}, [messages, nativeChat.state.messages, scrollToBottom]);

		// ── Session persistence helpers ──

		const createSession = useCallback(
			async (title: string): Promise<string> => {
        if (nativeConversationKey) return nativeConversationKey;
				// All chat sessions are workspace-level since the v3 three-column
				// refactor. The previous behavior — binding `filePath` on the
				// session whenever any content tab was active — caused the
				// workspace sidebar to hide perfectly normal chats started from
				// CRM views or virtual tabs (the sidebar still filters out
				// sessions with `filePath` set, which is the correct behavior
				// for legacy file-scoped sessions). Workspace context for the
				// agent is now carried per-message via `workspaceContext` on
				// POST /api/chat, so the session itself stays unscoped.
				const res = await fetch("/api/web-sessions", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ title }),
				});
				const data = await res.json();
				return data.session.id;
			},
			[nativeConversationKey],
		);

		// ── Stream reconnection ──
		// Attempts to reconnect to an active agent run for the given session.
		// Replays buffered SSE events and streams live updates.
		// Accepts either a web sessionId or a gateway sessionKey (subagent mode).
		const attemptReconnect = useCallback(
			async (
				sessionId: string,
				baseMessages: Array<{
					id: string;
					role: "user" | "assistant" | "system";
					parts: UIMessage["parts"];
				}>,
				options?: { sessionKey?: string },
			): Promise<boolean> => {
				const abort = new AbortController();
				reconnectAbortRef.current = abort;

				try {
					const sk = options?.sessionKey;
					const isGwSession = sk && !sk.includes(":subagent:") && !sk.includes(":web:");
					const streamUrl = isGwSession
						? `/api/gateway/chat/stream?sessionKey=${encodeURIComponent(sk)}`
						: sk
							? `/api/chat/stream?sessionKey=${encodeURIComponent(sk)}`
							: `/api/chat/stream?sessionId=${encodeURIComponent(sessionId)}`;
					const res = await fetch(
						streamUrl,
						{ signal: abort.signal },
					);
					if (!res.ok || !res.body) {
						return false; // No active run
					}

					// If the run already completed (still in the grace
					// period), skip the SSE replay -- the persisted
					// messages we already loaded are final.
					if (res.headers.get("X-Run-Active") === "false") {
						void res.body.cancel();
						return false;
					}

					setIsReconnecting(true);

					const parser = createStreamParser();
					const reader = res.body.getReader();
					const decoder = new TextDecoder();
					const reconnectMsgId = `reconnect-${sessionId}`;
					let buffer = "";
					let frameRequested = false;

					const updateUI = () => {
						// Guard: if the session was switched while a
						// rAF was pending, don't overwrite the new
						// session's messages with stale data.
						if (abort.signal.aborted) {return;}
						const assistantMsg = {
							id: reconnectMsgId,
							role: "assistant" as const,
							parts: parser.getParts() as UIMessage["parts"],
						};
						setMessages([
							...baseMessages,
							assistantMsg,
						]);
					};

					// Read the SSE stream
					// eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- loop reads until done
					while (true) {
						const { done, value } =
							await reader.read();
						if (done) {break;}

						buffer += decoder.decode(value, {
							stream: true,
						});

						// Parse SSE events (data: <json>\n\n)
						let idx;
						while (
							(idx = buffer.indexOf("\n\n")) !== -1
						) {
							const chunk = buffer.slice(0, idx);
							buffer = buffer.slice(idx + 2);

							if (chunk.startsWith("data: ")) {
								try {
									const event = JSON.parse(
										chunk.slice(6),
									);
									parser.processEvent(event);
								} catch {
									/* skip malformed events */
								}
							}
						}

						// Batch UI updates to animation frames
						if (!frameRequested) {
							frameRequested = true;
							requestAnimationFrame(() => {
								frameRequested = false;
								updateUI();
							});
						}
					}

					// Final update after stream ends
					updateUI();

					// Mark all messages as saved (server persisted them)
					if (!abort.signal.aborted) {
						for (const m of baseMessages) {
							savedMessageIdsRef.current.add(m.id);
						}
						savedMessageIdsRef.current.add(reconnectMsgId);
					}

					setIsReconnecting(false);
					reconnectAbortRef.current = null;
					return true;
				} catch (err) {
					if (
						(err as Error).name !== "AbortError"
					) {
						console.error(
							"Reconnection error:",
							err,
						);
					}
					setIsReconnecting(false);
					reconnectAbortRef.current = null;
					return false;
				}
			},
			[setMessages],
		);

		// v3 three-column refactor: file-scoped sessions were removed. The
		// center chat keeps its current session regardless of which file is
		// open on the right panel. `fileContext` (via `filePath`) only
		// augments the per-message workspaceContext payload — it never
		// resets the panel or swaps to a file-scoped session.

		// v3: auto-restore session on mount or URL change.
		// Note: this previously short-circuited when `filePath` was set (file-scoped chat mode);
		// that mode is gone now, so we always load the provided initialSessionId.
		const initialSessionHandled = useRef(false);
		const lastInitialSessionRef = useRef<string | null>(null);
		useEffect(() => {
			if (initializing || isSubagentMode || isGatewayMode || !initialSessionId) {
				return;
			}
			if (initialSessionHandled.current && initialSessionId === lastInitialSessionRef.current) {
				return;
			}
			initialSessionHandled.current = true;
			lastInitialSessionRef.current = initialSessionId;
			void handleSessionSelect(initialSessionId);
			// eslint-disable-next-line react-hooks/exhaustive-deps -- intentionally re-run when initialSessionId changes
		}, [initialSessionId, initializing]);

		// ── Subagent mode: load persisted messages + reconnect to active stream ──
		useEffect(() => {
			if (!subagentSessionKey || !subagentTask) {return;}
			let cancelled = false;

			reconnectAbortRef.current?.abort();
			void stop();
			savedMessageIdsRef.current.clear();
			setQueuedMessages([]);

			const taskMsg = {
				id: `task-${subagentSessionKey}`,
				role: "user" as const,
				parts: [{ type: "text" as const, text: subagentTask }] as UIMessage["parts"],
			};
			setMessages([taskMsg]);

			void (async () => {
				if (cancelled) {return;}

				// Load persisted messages from the subagent session JSONL
				let baseMessages: Array<{ id: string; role: "user" | "assistant"; parts: UIMessage["parts"] }> = [taskMsg];
				try {
					const msgRes = await fetch(`/api/web-sessions/${encodeURIComponent(subagentSessionKey)}`);
					if (cancelled) {return;}
					if (msgRes.ok) {
						const msgData = await msgRes.json();
						const sessionMessages: Array<{
							id: string;
							role: "user" | "assistant";
							content: string;
							parts?: Array<Record<string, unknown>>;
							html?: string;
							_streaming?: boolean;
						}> = msgData.messages || [];

						const completedMessages = sessionMessages.some((m) => m._streaming)
							? sessionMessages.filter((m) => !m._streaming)
							: sessionMessages;

						if (completedMessages.length > 0) {
							for (const msg of completedMessages) {
								if (msg.role === "user" && msg.html) {
									userHtmlMapRef.current.set(msg.id, msg.html);
								}
							}
							const uiMessages = completedMessages.map((msg) => {
								savedMessageIdsRef.current.add(msg.id);
								return {
									id: msg.id,
									role: msg.role,
									parts: (msg.parts ?? [{ type: "text" as const, text: msg.content }]) as UIMessage["parts"],
								};
							});
							baseMessages = [taskMsg, ...uiMessages];
							if (!cancelled) {
								setMessages(baseMessages);
							}
						}
					} else {
						// No persisted session file — use task message only
					}
				} catch {
					// ignore — fall through to reconnect with task message only
				}

				// Try to reconnect to an active stream (may be still running)
				if (!cancelled) {
					await attemptReconnect(subagentSessionKey, baseMessages, { sessionKey: subagentSessionKey });
				}
			})();

			return () => {
				cancelled = true;
				reconnectAbortRef.current?.abort();
			};
			// eslint-disable-next-line react-hooks/exhaustive-deps -- stable setters
		}, [subagentSessionKey, subagentTask, attemptReconnect]);

		// ── Gateway session mode: load transcript + reconnect to active stream ──
		useEffect(() => {
			if (!gatewaySessionKey || !gatewaySessionId) {return;}
			let cancelled = false;

			reconnectAbortRef.current?.abort();
			void stop();
			savedMessageIdsRef.current.clear();
			setQueuedMessages([]);
			setLoadingSession(true);

			void (async () => {
				let baseMessages: Array<{ id: string; role: "user" | "assistant"; parts: UIMessage["parts"] }> = [];
				try {
					const res = await fetch(`/api/gateway/sessions/${encodeURIComponent(gatewaySessionId)}`);
					if (cancelled) {return;}
					if (res.ok) {
						const data = await res.json();
						const sessionMessages: Array<{
							id: string;
							role: "user" | "assistant";
							content: string;
							parts?: Array<Record<string, unknown>>;
						}> = data.messages || [];

						const uiMessages = sessionMessages.map((msg) => {
							savedMessageIdsRef.current.add(msg.id);
							return {
								id: msg.id,
								role: msg.role,
								parts: (msg.parts ?? [{ type: "text" as const, text: msg.content }]) as UIMessage["parts"],
							};
						});
						baseMessages = uiMessages;
						if (!cancelled) {setMessages(baseMessages);}
					}
				} catch { /* ignore */ }

				if (!cancelled) {
					setLoadingSession(false);
					await attemptReconnect(gatewaySessionKey, baseMessages, { sessionKey: gatewaySessionKey });
				}
			})();

			return () => {
				cancelled = true;
				reconnectAbortRef.current?.abort();
			};
			// eslint-disable-next-line react-hooks/exhaustive-deps
		}, [gatewaySessionKey, gatewaySessionId, attemptReconnect]);

		// ── Poll for subagent spawns during active streaming ──
		const [hasRunningSubagents, setHasRunningSubagents] = useState(false);

		useEffect(() => {
			if (!currentSessionId || !onSubagentSpawned || visible === false) {return;}
			let cancelled = false;

			const poll = async () => {
				try {
					const res = await fetch(
						`/api/chat/subagents?sessionId=${encodeURIComponent(currentSessionId)}`,
					);
					if (cancelled || !res.ok) {return;}
					const data = await res.json();
					const subagents: Array<{
						sessionKey: string;
						runId: string;
						task: string;
						label?: string;
						status: "running" | "completed" | "error";
					}> = data.subagents ?? [];
					let anyRunning = false;
					for (const sa of subagents) {
						if (sa.status === "running") {anyRunning = true;}
						onSubagentSpawned({
							childSessionKey: sa.sessionKey,
							runId: sa.runId,
							task: sa.task,
							label: sa.label,
							parentSessionId: currentSessionId,
							status: sa.status,
						});
					}
					if (!cancelled) {setHasRunningSubagents(anyRunning);}
				} catch { /* ignore */ }
			};

			const stop = startVisiblePoll(poll, { everyMs: 3_000 });
			return () => { cancelled = true; stop(); };
		}, [currentSessionId, onSubagentSpawned, visible]);

		// ── Post-stream side-effects (file-reload, session refresh) ──
		// Message persistence is handled server-side by ActiveRunManager,
		// so we only refresh the file sessions list and notify the parent
		// when the file content may have changed.
		const prevStatusRef = useRef(runtimeStatus);
		const previousStatus = prevStatusRef.current;
		useEffect(() => {
			const wasStreaming =
				previousStatus === "streaming" ||
				previousStatus === "submitted";
			const isNowReady = runtimeStatus === "ready";

			if (wasStreaming && isNowReady && currentSessionId) {
				// Mark all current messages as saved — the server
				// already persisted them via ActiveRunManager.
				for (const m of messages) {
					savedMessageIdsRef.current.add(m.id);
				}

				// The agent may have written to the active file during the
				// stream; refresh its contents so the editor pane shows the
				// new state. Only relevant when this chat is bound to a file.
				if (filePath && onFileChanged) {
					fetch(
						`/api/workspace/file?path=${encodeURIComponent(filePath)}`,
					)
						.then((r) => r.json())
						.then((data) => {
							if (data.content) {
								onFileChanged(data.content);
							}
						})
						.catch(() => {});
				}

				onSessionsChange?.();
			}
		}, [
			previousStatus,
			status,
			messages,
			currentSessionId,
			filePath,
			onFileChanged,
			onSessionsChange,
			runtimeStatus,
		]);

		// ── Empty-stream error detection ──
		// When the stream completes (submitted/streaming → ready) but no
		// assistant message was produced, surface an error so the user knows
		// the request was lost.  We defer the check by one tick so the
		// `messages` state from `useChat` can settle — status can transition
		// to "ready" before the final message batch is committed to state.
		const emptyStreamTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
		useEffect(() => {
			if (nativeGateway) return;
			if (emptyStreamTimerRef.current) {
				clearTimeout(emptyStreamTimerRef.current);
				emptyStreamTimerRef.current = null;
			}

			const wasActive =
				previousStatus === "streaming" ||
				previousStatus === "submitted";
			const isNowReady = status === "ready";

			if (wasActive && isNowReady) {
				emptyStreamTimerRef.current = setTimeout(() => {
					emptyStreamTimerRef.current = null;
					const lastMsg = messages[messages.length - 1];
					const hasToolOnlyActivity = hasAssistantToolActivity(lastMsg ?? null);
					const hasVisibleReply = hasToolOnlyActivity
						? hasAssistantPostToolText(lastMsg ?? null)
						: hasAssistantText(lastMsg ?? null);
					const incompleteReplyReason = getIncompleteAssistantReplyReason(lastMsg ?? null);
					if (!hasVisibleReply && !hasToolOnlyActivity && !error) {
						setStreamError("No response received from agent.");
					} else if (!hasVisibleReply && hasToolOnlyActivity && !error) {
						setStreamError(
							incompleteReplyReason ?? "Agent finished tool activity but did not send a final text reply.",
						);
					} else {
						setStreamError(null);
					}
				}, 50);
			}
			if (status === "submitted") {
				setStreamError(null);
			}
			return () => {
				if (emptyStreamTimerRef.current) {
					clearTimeout(emptyStreamTimerRef.current);
					emptyStreamTimerRef.current = null;
				}
			};
		}, [previousStatus, status, messages, error, nativeGateway]);

		useEffect(() => {
			prevStatusRef.current = runtimeStatus;
		}, [runtimeStatus]);

		// ── Actions ──

		// Ref for handleNewSession so handleEditorSubmit doesn't depend on the hook order
		const handleNewSessionRef = useRef<() => void>(() => {});

		/** Submit from the Tiptap editor (called on Enter or send button).
		 *  `overrideAttachments` is used by the queue system to pass saved attachments directly. */
		/** A released group message whose post failed goes back to the head of the queue, and auto-release pauses. */
		const restoreGroupRelease = useCallback((item: QueuedMessage | null, eventId: string) => {
			if (!item) return;
			optimisticGroupIds.current.delete(eventId);
			setMessages((prev) => prev.filter((m) => m.id !== eventId));
			groupReleasePausedRef.current = true;
			setQueuedMessages((prev) => [item, ...prev]);
		}, [setMessages]);

		const handleEditorSubmit = useCallback(
			async (
				text: string,
				mentionedFiles: Array<{ name: string; path: string }>,
				html: string,
				overrideAttachments?: AttachedFile[],
			) => {
				if (submissionUnavailableRef.current || (nativeGateway && pendingRequestRef.current)) return;
				if (nativeGateway && text.startsWith("/") && !mentionedFiles.length) { await runSlash(text); return; }
				const hasText = text.trim().length > 0;
				const hasMentions = mentionedFiles.length > 0;
				// Use override attachments (from queue) or current state
				const readyFiles = overrideAttachments
					? overrideAttachments.filter((f) => !f.uploading && f.path)
					: attachedFiles.filter((f) => !f.uploading && f.path);
				const hasFiles = readyFiles.length > 0;

				// Blank input + pending queue + streaming agent:
				// "release" the first queued message now (interrupt the current
				// turn). Lets the user hit Enter on an empty input to push the
				// next queued item through immediately.
				if (!hasText && !hasMentions && !hasFiles) {
					if (!nativeGateway && isStreaming && queuedMessagesRef.current.length > 0) {
						const [nextQueued, ...rest] = queuedMessagesRef.current;
						setQueuedMessages(rest);
						if (groupKey) groupReleaseRef.current = nextQueued;
						void (async () => {
							await handleStopRef.current?.();
							// Wait for the useChat status to actually settle back
							// to "ready" — otherwise the recursive submit sees
							// isStreaming === true and re-queues the message.
							const deadline = Date.now() + 2000;
							while (Date.now() < deadline && isStreamingRef.current) {
								await new Promise((r) => setTimeout(r, 30));
							}
							try {
								await handleEditorSubmitRef.current?.(
									nextQueued.text,
									nextQueued.mentionedFiles,
									nextQueued.html,
									nextQueued.attachedFiles,
								);
							} finally {
								if (groupReleaseRef.current === nextQueued) groupReleaseRef.current = null;
							}
						})();
					}
					return;
				}

				const userText = text.trim();
				const currentAttachments = [...readyFiles];

				if (userText.toLowerCase() === "/new") {
					// Revoke blob URLs before clearing
					for (const f of attachedFiles) {
						if (f.localUrl) {URL.revokeObjectURL(f.localUrl);}
					}
					setAttachedFiles([]);
					handleNewSessionRef.current();
					return;
				}

				onConversationActivity?.();

				// Queue the message if the agent is still running. To release
				// a queued message early (interrupt the current turn), submit
				// an empty Enter — handled above.
				const releasingGroup = groupKey ? groupReleaseRef.current : null;
				if (groupKey && !releasingGroup) groupReleasePausedRef.current = false;
				// A group send never overtakes messages already waiting for the room to go idle.
				if (!nativeGateway && (isStreaming || (groupKey && !releasingGroup && queuedMessagesRef.current.length > 0))) {
					if (!overrideAttachments) {
						setAttachedFiles([]);
					}
					setQueuedMessages((prev) => [
						...prev,
						{
							id: crypto.randomUUID(),
							text: userText,
							html,
							mentionedFiles,
							attachedFiles: currentAttachments,
							createdAt: Date.now(),
						},
					]);
					return;
				}

				// Clear attachments (revoke blob URLs to free memory)
				if (!overrideAttachments && currentAttachments.length > 0) {
					for (const f of attachedFiles) {
						if (f.localUrl) {URL.revokeObjectURL(f.localUrl);}
					}
					setAttachedFiles([]);
				}

				let sessionId = currentSessionId;
				if (!sessionId && !nativeConversationKey && !isSubagentMode && !isGatewayMode) {
					const titleSource =
						userText || "File attachment";
					const title =
						titleSource.length > 60
							? titleSource.slice(0, 60) + "..."
							: titleSource;

					// Show the user's message immediately so they see something
					// happen even if createSession is slow (cold-start dev compile
					// can take 5-10s on the first hit).
					if (userText) {
						setOptimisticUserText(userText);
					}

					// Create the session lazily on first submit. This is the
					// only place where a workspace-level session is created
					// from the chat panel — the previous mount-time warmup
					// was removed because it produced empty session rows in
					// the sidebar whenever a user opened a chat and walked
					// away without typing.
					sessionId = await createSession(title);
					setCurrentSessionId(sessionId);
					sessionIdRef.current = sessionId;
					onActiveSessionChange?.(sessionId);
					onSessionsChange?.();
				}

				// Two prefix kinds, two destinations:
				//
				// 1. `[Attached files: …]` stays inline in the user message
				//    text. chat-message.tsx parses it back out to render
				//    the AttachedFilesCard above the bubble, so this prefix
				//    is load-bearing for the UI. The session-title cleaner
				//    strips it, so titles still read like normal prose.
				// 2. `[Context: workspace …]` and `[Selected table …]` are
				//    agent-only signals (no UI affordance). They move to a
				//    structured `workspaceContext` body field so they never
				//    end up in the persisted user text — that polluted
				//    chat titles in the sidebar and was the bug report.
				const allFilePaths = [
					...mentionedFiles.map((f) => f.path),
					...currentAttachments.map((f) => f.path),
				];

				let messageText = userText;
				if (allFilePaths.length > 0) {
					const prefix = `[Attached files: ${allFilePaths.join(", ")}]`;
					messageText = messageText
						? `${prefix}\n\n${messageText}`
						: prefix;
				}

				const announceFilePath =
					!!fileContext &&
					lastAnnouncedFilePathRef.current !== fileContext.path;

				const workspaceContext: WorkspaceContext = {};
				if (announceFilePath && fileContext) {
					workspaceContext.filePath = fileContext.path;
					workspaceContext.isDirectory = fileContext.isDirectory;
				}
				if (fileContext?.tableSelection) {
					workspaceContext.tableSelection = fileContext.tableSelection;
				}

				if (announceFilePath && fileContext) {
					lastAnnouncedFilePathRef.current = fileContext.path;
				}

				pendingHtmlRef.current = html;

				wantsToBePinnedRef.current = true;

				if (nativeGateway) {
					// Gateway owns its aggregate queue; Stop interrupts the run AND clears that queue.
					// Uploaded images travel as their workspace paths in the `[Attached files: …]` prefix;
					// the server reads the bytes from disk. Inlining base64 here pushed image prompts past
					// the proxy's 1 MB request-body cap (HTML 413 -> "Unexpected token '<'").
					attachmentAttemptRef.current++;
					setAttachmentError(null);
					await nativeChat.send({ text: messageText, context: workspaceContext, html });
				} else if (gatewaySessionKey) {
					// The gateway flow is a separate transport (POST /api/gateway/chat
					// sends `{message: string}` to an upstream gateway that owns
					// session storage). It still expects an inline-prefixed prompt
					// for ALL signals — including Context/Selected-table — since
					// it has no `workspaceContext` field, so assemble the full
					// legacy messageText for that path only.
					let gatewayMessageText = messageText;
					if (announceFilePath && fileContext) {
						const label = fileContext.isDirectory ? "directory" : "file";
						gatewayMessageText = `[Context: workspace ${label} '${fileContext.path}']\n\n${gatewayMessageText}`;
					}
					if (fileContext?.tableSelection) {
						gatewayMessageText = `${formatTableSelectionContext(fileContext.tableSelection)}\n\n${gatewayMessageText}`;
					}

					// Key the HTML map by the SAME text the UI message will carry,
					// so chat-message.tsx's `userHtmlMap.get(textContent)` lookup
					// matches and the rich rendering (mention pills etc.) is
					// preserved on first render of the user's bubble.
					userHtmlMapRef.current.set(gatewayMessageText, html);

					const userMsg = {
						id: `user-${Date.now()}`,
						role: "user" as const,
						parts: [{ type: "text" as const, text: gatewayMessageText }] as UIMessage["parts"],
					};
					setMessages((prev) => [...prev, userMsg]);

					try {
						const res = await fetch("/api/gateway/chat", {
							method: "POST",
							headers: { "Content-Type": "application/json" },
							body: JSON.stringify({ sessionKey: gatewaySessionKey, message: gatewayMessageText }),
						});
						if (res.ok && res.body) {
							setStreamError(null);
							await attemptReconnect(gatewaySessionKey, [], { sessionKey: gatewaySessionKey });
						} else {
							const gatewayError = await res.text().catch(() => "");
							setStreamError(gatewayError || "Failed to send message.");
						}
					} catch {
						setStreamError("Failed to send message.");
					}
				} else if (groupKey) {
					// Group chats post to the room log instead of streaming through /api/chat.
					userHtmlMapRef.current.set(messageText, html);
					const eventId = crypto.randomUUID();
					optimisticGroupIds.current.add(eventId);
					setMessages((prev) => [...prev, { id: eventId, role: "user" as const, parts: [{ type: "text" as const, text: messageText }] as UIMessage["parts"] }]);
					setGroupSending(true);
					try {
						const res = await fetch(`/api/hermes/conversations/${encodeURIComponent(groupKey)}`, {
							method: "POST",
							headers: { "Content-Type": "application/json" },
							body: JSON.stringify({ message: messageText, eventId }),
						});
						if (res.ok) { setStreamError(null); applyGroupDetail(await res.json()); }
						else {
							const failure = await res.json().catch(() => ({ error: "" }));
							if (res.status === 404 && failure.error === "not_found") { purgeConversation(groupKey); }
							else { setStreamError(failure.error || "Failed to send message."); restoreGroupRelease(releasingGroup, eventId); }
						}
					} catch {
						setStreamError("Failed to send message.");
						restoreGroupRelease(releasingGroup, eventId);
					} finally {
						if (releasingGroup && groupReleaseRef.current === releasingGroup) groupReleaseRef.current = null;
						setGroupSending(false);
					}
				} else {
					// /api/chat path: send messageText (raw text + inline
					// attachments prefix only) + structured workspaceContext
					// via the transport body callback.
					//
					// useChat's sendMessage will create a UI message whose
					// text part equals `messageText`, so key the HTML map by
					// `messageText` to match chat-message.tsx's lookup.
					userHtmlMapRef.current.set(messageText, html);
					if (Object.keys(workspaceContext).length > 0) {
						pendingWorkspaceContextRef.current = workspaceContext;
					}
					void sendMessage({ text: messageText });
				}

				setTimeout(() => {
					editorRef.current?.focus();
				}, 200);
			},
			[
				attachedFiles,
				isStreaming,
				currentSessionId,
				createSession,
				onActiveSessionChange,
				onSessionsChange,
				fileContext,
				sendMessage,
				gatewaySessionKey,
				attemptReconnect,
				onConversationActivity,
				isSubagentMode,
				setMessages,
				nativeConversationKey,
				groupKey,
				applyGroupDetail,
				restoreGroupRelease,
				purgeConversation,
				nativeGateway,
				nativeChat.send,
				nativeChat.readOnly,
				nativeChat.connection,
				runSlash,
			],
		);

		// Keep the ref in sync so the interrupt path can call the latest
		// handleEditorSubmit (the useCallback above is re-memoized when deps
		// change, notably `isStreaming`).
		useLayoutEffect(() => { handleEditorSubmitRef.current = handleEditorSubmit; }, [handleEditorSubmit]);

		const handleQuestionAnswer = useCallback(
			(answerText: string) => {
				void handleEditorSubmit(answerText, [], "", []);
			},
			[handleEditorSubmit],
		);

		// ── Group queue flush ──
		// A room has no stream status to flip; it reports idle through polls. A user message posted while members
		// work cancels their in-flight turns, so release one queued message only after two consecutive successful
		// polls report idle (a hung or failed poll never counts), never while a send is in flight.
		useEffect(() => {
			if (!groupKey || isStreaming || groupSending || groupIdlePolls < GROUP_QUEUE_IDLE_POLLS || queuedMessages.length === 0) return;
			if (groupReleaseRef.current || groupReleasePausedRef.current) return;
			const [next, ...rest] = queuedMessages;
			groupReleaseRef.current = next;
			setQueuedMessages(rest);
			setGroupIdlePolls(0);
			void Promise.resolve(handleEditorSubmitRef.current?.(next.text, next.mentionedFiles, next.html, next.attachedFiles))
				.finally(() => { if (groupReleaseRef.current === next) groupReleaseRef.current = null; });
		}, [groupKey, isStreaming, groupSending, groupIdlePolls, queuedMessages]);

		// ── Queue flush: send the next queued message once the stream finishes ──
		const prevFlushStatusRef = useRef(status);
		useEffect(() => {
			if (nativeGateway || groupKey) return;
			const wasStreaming =
				prevFlushStatusRef.current === "streaming" ||
				prevFlushStatusRef.current === "submitted";
			const isNowReady = status === "ready";
			prevFlushStatusRef.current = status;

			if (wasStreaming && isNowReady && queuedMessages.length > 0) {
				const [next, ...rest] = queuedMessages;
				setQueuedMessages(rest);
				// Revoke blob URLs from queued attachments (no longer needed for thumbnails)
				for (const f of next.attachedFiles) {
					if (f.localUrl) {URL.revokeObjectURL(f.localUrl);}
				}
				// Use a microtask so React can settle the status update first.
				queueMicrotask(() => {
					void handleEditorSubmit(next.text, next.mentionedFiles, next.html, next.attachedFiles);
				});
			}
		}, [status, queuedMessages, handleEditorSubmit, nativeGateway, groupKey]);

		const handleSessionSelect = useCallback(
			async (sessionId: string) => {
				if (nativeGateway) {
					setCurrentSessionId(sessionId);
					sessionIdRef.current = sessionId;
					setLoadingSession(false);
					onActiveSessionChange?.(sessionId);
					return;
				}
				if (sessionId === currentSessionId) {
					return;
				}

			// Stop any active stream/reconnection for the old session.
			reconnectAbortRef.current?.abort();
			void stop();

				setLoadingSession(true);
				setCurrentSessionId(sessionId);
				sessionIdRef.current = sessionId;
				onActiveSessionChange?.(sessionId);
				savedMessageIdsRef.current.clear();
				// Force a fresh file-context announcement on the first message of this session.
				lastAnnouncedFilePathRef.current = null;
				setQueuedMessages([]);

				try {
					const response = await fetch(
						nativeConversationKey ? `/api/hermes/conversations/${encodeURIComponent(nativeConversationKey)}` : `/api/web-sessions/${sessionId}`,
					);
					if (nativeConversationKey && response.status === 404 && (await response.clone().json().catch(() => ({}))).error === "not_found") {
						purgeConversation(nativeConversationKey);
						setLoadingSession(false);
						return;
					}
					if (!response.ok) {
						console.warn(`Session ${sessionId} not found (${response.status}), starting fresh.`);
						setMessages([]);
						setLoadingSession(false);
						return;
					}

					const data = await response.json();
					if (nativeConversationKey) {
						// A response that settles after revocation must not restore the transcript.
						if (revokedKeyRef.current === nativeConversationKey) { setLoadingSession(false); return; }
						if (!nativeGateway) setDetailAccess({ key: nativeConversationKey, access: parseConversationAccess(data.conversation?.access) });
					}
					const sessionMessages: Array<{
						id: string;
						role: "user" | "assistant";
						content: string;
						parts?: Array<Record<string, unknown>>;
						html?: string;
						_streaming?: boolean;
						memberId?: string; turnId?: string;
						/** Group chats only: which agent wrote the message. */
						profile?: string;
						name?: string;
					}> = data.messages || [];

					const hasStreaming = sessionMessages.some(
						(m) => m._streaming,
					);
					const completedMessages = hasStreaming
						? sessionMessages.filter(
								(m) => !m._streaming,
							)
						: sessionMessages;

					userHtmlMapRef.current.clear();
					for (const msg of completedMessages) {
						if (msg.role === "user" && msg.html) {
							userHtmlMapRef.current.set(msg.id, msg.html);
						}
					}

					const uiMessages = completedMessages.map(
						(msg) => {
							savedMessageIdsRef.current.add(msg.id);
							return {
								id: msg.id,
								role: msg.role,
								parts: (msg.parts ?? [
									{
										type: "text" as const,
										text: msg.content,
									},
								]) as UIMessage["parts"],
								...(msg.profile ? { metadata: { profile: msg.profile, name: msg.name, memberId: msg.memberId, turnId: msg.turnId } } : {}),
							};
						},
					);

					setMessages(uiMessages);
					if (groupKey) { groupCursorRef.current = typeof data.cursor === "number" ? data.cursor : 0; setGroupWorking(data.conversation?.working === true); setGroupIdlePolls(0); updateGroupWork(data); }

					// Clear loading state *before* reconnecting — the
					// persisted messages are now visible.  attemptReconnect
					// manages its own `isReconnecting` state which shows
					// "Resuming stream..." instead of "Loading session...".
					setLoadingSession(false);

					// Always try to reconnect -- the stream endpoint
					// returns 404 gracefully if no active run exists,
					// and this avoids missing runs whose _streaming
					// flag hasn't been persisted yet.
					if (!nativeConversationKey) await attemptReconnect(sessionId, uiMessages);
				} catch (err) {
					console.error("Error loading session:", err);
					setLoadingSession(false);
				}
			},
			[
				currentSessionId,
				setMessages,
				onActiveSessionChange,
				stop,
				attemptReconnect,
        nativeConversationKey,
				groupKey,
				nativeGateway,
				purgeConversation,
			],
		);

		const handleNewSession = useCallback(() => {
      if (nativeConversationKey) { onNewChatSession?.(); return; }
			reconnectAbortRef.current?.abort();
			void stop();
			setIsReconnecting(false);
			setCurrentSessionId(null);
			sessionIdRef.current = null;
			onActiveSessionChange?.(null);
			setMessages([]);
			savedMessageIdsRef.current.clear();
			userHtmlMapRef.current.clear();
			lastAnnouncedFilePathRef.current = null;
			newSessionPendingRef.current = false;
			setQueuedMessages([]);
			requestAnimationFrame(() => {
				editorRef.current?.focus();
			});
		}, [setMessages, onActiveSessionChange, stop, nativeConversationKey, onNewChatSession]);

		// Keep the ref in sync so handleEditorSubmit can call it
		handleNewSessionRef.current = handleNewSession;

		useImperativeHandle(
			ref,
			() => ({
			loadSession: handleSessionSelect,
			newSession: async () => { handleNewSession(); },
				sendNewMessage: async (text: string) => {
					if (submissionUnavailableRef.current) return;
					onConversationActivity?.();
					if (nativeGateway) { await handleEditorSubmitRef.current?.(text, [], `<p>${text.replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[c]!)}</p>`); return; }
          if (groupKey) { await handleEditorSubmitRef.current?.(text, [], `<p>${text.replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[c]!)}</p>`); return; }
          if (nativeConversationKey) { await sendMessage({ text }); return; }
					handleNewSession();
					const title =
						text.length > 60 ? text.slice(0, 60) + "..." : text;
					const sessionId = await createSession(title);
					setCurrentSessionId(sessionId);
					sessionIdRef.current = sessionId;
					onActiveSessionChange?.(sessionId);
					onSessionsChange?.();
					wantsToBePinnedRef.current = true;
					void sendMessage({ text });
				},
				insertFileMention: (name: string, path: string) => {
					editorRef.current?.insertFileMention(name, path);
				},
			}),
			[handleSessionSelect, handleNewSession, createSession, onActiveSessionChange, onSessionsChange, onConversationActivity, sendMessage, groupKey, nativeGateway, nativeConversationKey],
		);

		// ── Stop handler (aborts server-side run + client-side stream) ──
		const handleStop = useCallback(async () => {
			if (nativeGateway) { await nativeChat.interrupt(); return; }
			if (nativeConversationKey && !canWrite) { return; }
			// Abort reconnection stream if active (immediate visual feedback).
			reconnectAbortRef.current?.abort();
			setIsReconnecting(false);

			// Read from refs to avoid stale closures — sessionIdRef is updated
			// synchronously in handleEditorSubmit, so it's always current even
			// if React hasn't re-rendered with the new state yet.
			const sk = subagentSessionKeyRef.current;
			const sid = sessionIdRef.current;
			const stopKey = sk || sid;
			if (stopKey) {
				try {
					await fetch(nativeConversationKey ? `/api/hermes/conversations/${encodeURIComponent(nativeConversationKey)}` : "/api/chat/stop", {
						method: "POST",
						headers: {
							"Content-Type": "application/json",
						},
						body: JSON.stringify(
							sk
								? { sessionKey: sk }
								: nativeConversationKey ? { action: "stop" } : { sessionId: sid },
						),
					});
				} catch { /* ignore */ }
			}

			// Stop the useChat transport stream (transitions status → "ready").
			void stop();
		}, [stop, nativeConversationKey, nativeGateway, nativeChat.interrupt, canWrite]);

		// Keep the ref in sync so handleEditorSubmit can call stop without
		// depending on handleStop (would create a dependency cycle).
		useEffect(() => { handleStopRef.current = handleStop; }, [handleStop]);

		// ── Queue handlers ──

		const removeQueuedMessage = useCallback((id: string) => {
			setQueuedMessages((prev) => prev.filter((m) => m.id !== id));
		}, []);

		const updateQueuedMessageText = useCallback((id: string, text: string) => {
			setQueuedMessages((prev) => prev.map((m) => m.id === id ? { ...m, text } : m));
		}, []);

		/** Force-send: stop the agent, then immediately submit this queued message. */
		const forceSendQueuedMessage = useCallback(
			async (id: string) => {
				const msg = queuedMessages.find((m) => m.id === id);
				if (!msg) {return;}
				// Remove it from the queue first.
				setQueuedMessages((prev) => prev.filter((m) => m.id !== id));
				// Stop the current agent run.
				await handleStop();
				// Submit the message after a short delay to let status settle.
				setTimeout(() => {
					void handleEditorSubmit(msg.text, msg.mentionedFiles, msg.html, msg.attachedFiles);
				}, 100);
			},
			[queuedMessages, handleStop, handleEditorSubmit],
		);

		// ── Attachment handlers ──

		const removeAttachment = useCallback((id: string) => {
			setAttachedFiles((prev) => {
				const removed = prev.find((f) => f.id === id);
				if (removed?.localUrl) {URL.revokeObjectURL(removed.localUrl);}
				return prev.filter((f) => f.id !== id);
			});
		}, []);

		const clearAllAttachments = useCallback(() => {
			setAttachedFiles((prev) => {
				for (const f of prev) {
					if (f.localUrl) {URL.revokeObjectURL(f.localUrl);}
				}
				return [];
			});
		}, []);

		/** Upload native files (e.g. dropped from Finder/Desktop) and attach them.
		 *  Shows files instantly with a local preview, then uploads in the background. */
		const uploadAndAttachNativeFiles = useCallback(
			async (files: FileList) => {
				if (pendingRequestRef.current) return;
				const scope = attachmentScopeRef.current;
				const attempt = ++attachmentAttemptRef.current;
				const isCurrentScope = () => scope === attachmentScopeRef.current;
				const canShowError = () => isCurrentScope() && attempt === attachmentAttemptRef.current;
				setAttachmentError(null);
				const {
					files: preparedFiles,
					errors: preparationErrors,
				} = await prepareFilesForChatUpload(files);
				if (!isCurrentScope()) return;
				if (preparationErrors.length > 0 && canShowError()) {
					const summary = preparationErrors.length === 1
						? preparationErrors[0]
						: `${preparationErrors.length} images couldn't be prepared for vision. ${preparationErrors[0]}`;
					setAttachmentError(summary);
				}
				if (preparedFiles.length === 0) {
					return;
				}
				const fileArray = preparedFiles;

				// Immediately add placeholder entries with local blob URLs
				const placeholders: AttachedFile[] = fileArray.map((file) => ({
					id: `pending-${Date.now()}-${Math.random().toString(36).slice(2)}`,
					name: file.name,
					path: "",
					uploading: true,
					localUrl: URL.createObjectURL(file),
				}));
				setAttachedFiles((prev) => [...prev, ...placeholders]);

				// Upload each file in the background and update the entry
				for (let i = 0; i < fileArray.length; i++) {
					const file = fileArray[i];
					const placeholderId = placeholders[i].id;
					const localUrl = placeholders[i].localUrl;

					const form = new FormData();
					form.append("file", file);
					fetch("/api/workspace/upload", {
						method: "POST",
						body: form,
					})
						.then(async (res) => {
							const json = await res.json().catch(() => null) as { ok?: boolean; path?: string; error?: string } | null;
							if (!res.ok) {
								throw new Error(json?.error || `Upload failed (HTTP ${res.status})`);
							}
							if (!json?.ok || typeof json.path !== "string" || !json.path) {
								throw new Error("Upload response did not include a file path");
							}
							return json.path;
						})
						.then((path) => {
							if (!isCurrentScope()) return;
							// Replace placeholder with the real uploaded file
							setAttachedFiles((prev) =>
								prev.map((f) =>
									f.id === placeholderId
										? { ...f, path, uploading: false }
										: f,
								),
							);
						})
						.catch((cause: unknown) => {
							if (!isCurrentScope()) return;
							const detail = cause instanceof Error ? cause.message : "Upload failed. Please try again.";
							if (canShowError()) setAttachmentError(`${file.name}: ${detail}`);
							setAttachedFiles((prev) => prev.filter((f) => f.id !== placeholderId));
							if (localUrl) {URL.revokeObjectURL(localUrl);}
						});
				}
			},
			[],
		);

		// ── Active stream status row ──

		const lastMsg = messages.length > 0 ? messages[messages.length - 1] : null;
		const streamActivityLabel = getStreamActivityLabel({
			loadingSession,
			isReconnecting,
			status,
			hasRunningSubagents,
			lastMessage: lastMsg,
		});
		const showStreamActivity = !groupKey && isStreaming && !!streamActivityLabel;

		// Gateway chats get their transcript from a snapshot after mount; until it lands the
		// message list is empty, which must not be mistaken for a new conversation.
		const nativeHydrating =
			nativeGateway &&
			nativeChat.state.hydrating &&
			nativeChat.state.messages.length === 0 &&
			!nativeChat.state.busy &&
			nativeChat.connection !== "lost";
		const transcriptLoading = initializing || loadingSession || nativeHydrating;

		const showHeroState =
			(nativeGateway ? nativeChat.state.messages.length === 0 && !nativeChat.state.busy && nativeChat.state.pendingRequests.length === 0 : messages.length === 0) &&
			!isSubagentMode &&
			!transcriptLoading &&
			optimisticUserText === null;

		// ── Input bar content (shared between hero and bottom positions) ──

		const inputBarContent = accessRevoked ? (
			<aside role="status" aria-label="Access removed" className="mx-3 mb-3 rounded-lg border border-[var(--color-border)] px-3 py-2 text-[13px] text-[var(--color-text-muted)]">You no longer have access to this chat.</aside>
		) : nativeGateway && nativeChat.readOnly ? (
			// Read-only (cron/webhook) chats show no composer, attachments or voice input at all.
			<ReadOnlyNotice source={nativeChat.readOnly.source} onBranch={canDerive ? async () => { const conversation = await nativeChat.branch(); if (conversation) onBranched?.(conversation); } : undefined} />
		) : (
			<>
				{nativeGateway && <PromptDock key={nativeConversationKey} composerTarget={clarifyComposerTarget} disabled={transcriptLoading || nativeChat.connection === "lost"} state={nativeChat.state} subagents={nativeChat.subagents} todos={nativeChat.todos} profile={agentProfile} tails={nativeChat.tails} queued={nativeChat.queuedMessages} goal={nativeChat.goal} busy={nativeChat.state.busy} onGoalControl={nativeChat.goalControl} callbacks={{
					onApproval: nativeChat.approve, onClarify: nativeChat.answerClarify,
					onSubagentTail: nativeChat.subagentTail, onSubagentSteer: nativeChat.subagentSteer,
					onSubagentInterrupt: nativeChat.subagentInterrupt, onRetry: canWrite ? nativeChat.retry : undefined,
				}} canWrite={canWrite} canApprove={canApprove} />}
				{groupKey && <PromptDock key={groupKey} state={{ pendingRequests: [], sessionId: groupKey }} subagents={NO_SUBAGENTS} callbacks={NO_DOCK_CALLBACKS}
					queued={queuedMessages.map(message => ({ id: message.id, text: message.text, steer: false }))} />}
				<div ref={setClarifyComposerTarget} hidden={!clarificationOpen} />
				{viewOnly && <p role="status" className="px-3 pb-1 text-[11px] text-[var(--color-text-muted)]">You can read this chat but not send messages.</p>}
				{clarificationOpen && <div className="px-3 pb-2 text-[11px] text-[var(--color-text-muted)]">
					{attachedFiles.length > 0 && <p>Attachments are saved for your next message. Answers are text only.</p>}
					{isStreaming && <button type="button" onClick={() => handleStop()} className="min-h-9 rounded-md px-2 focus-visible:outline-2">Stop generating</button>}
				</div>}
				{/* Keep the ordinary editor and attachment draft mounted, never reuse them as an answer. */}
				<div hidden={clarificationOpen}>
				{!nativeGateway && !groupKey && queuedMessages.length > 0 && (
					<div className={compact ? "px-2 pt-2" : "px-3 pt-3"}>
						<div
							className="rounded-xl border overflow-hidden"
							style={{
								background: "var(--color-surface)",
								borderColor: "var(--color-border)",
								boxShadow: "var(--shadow-sm)",
							}}
						>
							<div
								className="px-3 py-1.5 text-[10px] font-semibold uppercase tracking-wider"
								style={{ color: "var(--color-text-muted)", background: "var(--color-surface-hover)" }}
							>
								Queue ({queuedMessages.length})
							</div>
							<div className="flex flex-col p-2">
								{queuedMessages.map((msg, idx) => (
									<QueueItem
										key={msg.id}
										msg={msg}
										idx={idx}
										onEdit={updateQueuedMessageText}
										onSendNow={forceSendQueuedMessage}
										onRemove={removeQueuedMessage}
									/>
								))}
							</div>
						</div>
					</div>
				)}

				{!isSubagentMode && (
					<AttachmentStrip
						files={attachedFiles}
						compact={compact}
						onRemove={removeAttachment}
						onClearAll={clearAllAttachments}
					/>
				)}

				
				<NativeSlashComposer status={nativeGateway && (slashBusy || commandStatus) ? { text: commandStatus?.text ?? "Running command…", tone: commandStatus?.tone ?? "info", onCancel: commandStatus?.tone === "pending" ? () => { setDeferredSlash(null); setCommandStatus(null); } : undefined } : undefined} chat={nativeChat} text={composerText} enabled={nativeGateway && !submissionUnavailable} busy={slashBusy} setText={text => editorRef.current?.setText(text)} run={command => { void runSlash(command); }}>
				<ChatEditor
					multiline
					ref={editorRef}
					onSubmit={handleEditorSubmit}
					onChange={(isEmpty) => { setEditorEmpty(isEmpty); onDraftChange?.(!isEmpty); }}
					onTextChange={setComposerText}
					onNativeFileDrop={isSubagentMode ? undefined : uploadAndAttachNativeFiles}
					placeholder="What are we cooking?"
					submitDisabled={submissionUnavailable}
					compact={compact}
					searchFn={searchFn}
					agents={groupKey ? groupAgents : undefined}
				/>
				</NativeSlashComposer>
				{conversationUnselected && onChooseConversation && <button type="button" onClick={() => onChooseConversation()} className="mx-3 mb-2 min-h-11 rounded-md px-2 text-left text-xs text-[var(--color-text-muted)] hover:bg-[var(--color-surface-hover)] focus-visible:outline-2">Choose an agent to send this draft</button>}

				<div className={`flex items-center justify-between ${compact ? "px-2 pb-1.5" : "px-3 pb-2.5"}`}>
					<div className="flex min-w-0 flex-1 items-center gap-1">
						{!isSubagentMode && (
							<>
								<input
									ref={fileInputRef}
									type="file"
									multiple
									className="hidden"
									onChange={(e) => {
										if (e.target.files && e.target.files.length > 0) {
											void uploadAndAttachNativeFiles(e.target.files);
										}
										e.target.value = "";
									}}
								/>
								<button
									type="button"
									disabled={pendingNativeRequest}
									onClick={() => fileInputRef.current?.click()}
									className="min-h-11 min-w-11 md:min-h-0 md:min-w-0 p-1.5 rounded-lg hover:opacity-80 transition-opacity"
									style={{
										color: attachedFiles.length > 0 ? "var(--color-accent)" : "var(--color-text-muted)",
									}}
									title="Attach files"
								>
									<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
										<path d="m21.44 11.05-9.19 9.19a6 6 0 0 1-8.49-8.49l8.57-8.57A4 4 0 1 1 18 8.84l-8.59 8.57a2 2 0 0 1-2.83-2.83l8.49-8.48" />
									</svg>
								</button>
							</>
						)}
						{nativeGateway && nativeConversationKey && <NativeModelControls key={nativeConversationKey} conversationKey={nativeConversationKey} chat={nativeChat} disabled={submissionUnavailable} />}
					</div>
					<div className="flex items-center gap-1.5">
						<ChatVoiceInputButton
							compact={compact}
							disabled={pendingNativeRequest || transcriptLoading || (nativeGateway && (!!nativeChat.readOnly || nativeChat.connection === "lost"))}
							preferServerTranscription={preferServerVoiceInput}
							onTranscript={handleVoiceTranscript}
						/>
						{isStreaming ? (
							<button
								type="button"
								onClick={() => handleStop()}
								className={`${compact ? "w-6 h-6" : "w-7 h-7"} rounded-full flex items-center justify-center`}
								style={{ background: "var(--color-text)", color: "var(--color-bg)" }}
								title="Stop generating"
							>
								<svg width="8" height="8" viewBox="0 0 10 10" fill="currentColor">
									<rect width="10" height="10" rx="1.5" />
								</svg>
							</button>
						) : (
							<button
								type="button"
								onClick={() => editorRef.current?.submit()}
								disabled={submissionUnavailable || (editorEmpty && attachedFiles.length === 0)}
								className={`${compact ? "w-6 h-6" : "w-7 h-7"} rounded-full flex items-center justify-center disabled:opacity-50 disabled:cursor-not-allowed`}
								style={{
									background: !editorEmpty || attachedFiles.length > 0 ? "var(--color-accent-fill)" : "var(--color-text-muted)",
									color: !editorEmpty || attachedFiles.length > 0 ? "var(--color-accent-foreground)" : "var(--color-bg)",
								}}
								title="Send message"
							>
								<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
									<path d="M12 19V5" />
									<path d="m5 12 7-7 7 7" />
								</svg>
							</button>
						)}
					</div>
				</div>
				</div>
			</>
		);

		const inputBarContainer = (onDragOverHandler: React.DragEventHandler, onDragLeaveHandler: React.DragEventHandler, onDropHandler: React.DragEventHandler) => (
			<div
				data-chat-drop-target=""
				data-composer-pill={(groupKey && queuedMessages.length > 0) || nativeGateway && (nativeChat.state.pendingRequests.length > 0 || nativeChat.subagents.items.length > 0 || nativeChat.todos.visible.length > 0 || nativeChat.todos.retained.length > 0 || nativeChat.queuedMessages.length > 0 || Boolean(nativeChat.goal)) ? "gradient" : "glass"}
				className={`${compact ? "rounded-2xl" : "rounded-3xl"} overflow-hidden border shadow-[0_0_32px_rgba(0,0,0,0.07)] transition-[outline,box-shadow,border-color] motion-reduce:transition-none duration-150 ease-out focus-within:border-[var(--color-border-strong)]! data-drag-hover:outline-2 data-drag-hover:outline-dashed data-drag-hover:outline-(--color-accent) data-drag-hover:-outline-offset-2 data-drag-hover:shadow-[0_0_0_4px_color-mix(in_srgb,var(--color-accent)_15%,transparent),0_0_32px_rgba(0,0,0,0.07)]!`}
				style={{
					background: (groupKey && queuedMessages.length > 0) || nativeGateway && (nativeChat.state.pendingRequests.length > 0 || nativeChat.subagents.items.length > 0 || nativeChat.todos.visible.length > 0 || nativeChat.todos.retained.length > 0 || nativeChat.queuedMessages.length > 0 || Boolean(nativeChat.goal))
						? "linear-gradient(to bottom, var(--color-surface-hover) 0%, var(--color-bg) min(300px, 70%), var(--color-bg) 100%)"
						: "color-mix(in srgb, var(--color-surface) 75%, transparent)",
					backdropFilter: "blur(16px) saturate(180%)",
					WebkitBackdropFilter: "blur(16px) saturate(180%)",
					borderColor: "var(--color-border)",
				}}
				onDragOver={onDragOverHandler}
				onDragLeave={onDragLeaveHandler}
				onDrop={onDropHandler}
			>
				{inputBarContent}
			</div>
		);

		const handleInputDragOver: React.DragEventHandler = (e) => {
			if (pendingRequestRef.current) { e.preventDefault(); return; }
			if (
				e.dataTransfer?.types.includes("application/x-file-mention") ||
				e.dataTransfer?.types.includes("Files")
			) {
				e.preventDefault();
				e.dataTransfer.dropEffect = "copy";
				(e.currentTarget as HTMLElement).setAttribute("data-drag-hover", "");
			}
		};
		const handleInputDragLeave: React.DragEventHandler = (e) => {
			if (!e.currentTarget.contains(e.relatedTarget as Node)) {
				(e.currentTarget as HTMLElement).removeAttribute("data-drag-hover");
			}
		};
		const handleInputDrop: React.DragEventHandler = (e) => {
			if (pendingRequestRef.current) { e.preventDefault(); return; }
			(e.currentTarget as HTMLElement).removeAttribute("data-drag-hover");
			const data = e.dataTransfer?.getData("application/x-file-mention");
			if (data) {
				e.preventDefault();
				e.stopPropagation();
				try {
					const { name, path } = JSON.parse(data) as { name: string; path: string };
					if (name && path) {
						editorRef.current?.insertFileMention(name, path);
					}
				} catch { /* ignore */ }
				return;
			}
			const files = e.dataTransfer?.files;
			if (files && files.length > 0) {
				e.preventDefault();
				e.stopPropagation();
				void uploadAndAttachNativeFiles(files);
			}
		};

		// ── Render ──

		return (
			<div
				ref={panelRef}
				className="@container relative h-full min-h-0 flex flex-col overflow-hidden"
				style={{ background: "var(--color-main-bg)" }}
			>
				{/* Header — sticky glass bar */}
				<header
					data-chat-chrome="panel"
					className={`${composerStyles.header} pl-4 pr-2 h-10 flex shrink-0 items-center gap-2 ${isSubagentMode ? "" : "justify-between"} z-20`}
				>
				{headerLeftSlot && <div className="flex items-center shrink-0">{headerLeftSlot}</div>}
				{isSubagentMode ? (
					<>
						<button
							type="button"
							onClick={onBack}
							className="p-1.5 rounded-lg flex-shrink-0"
							style={{ color: "var(--color-text-muted)" }}
							title="Back to parent chat"
						>
							<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
								<path d="m12 19-7-7 7-7" />
								<path d="M19 12H5" />
							</svg>
						</button>
						<div className="min-w-0 flex-1">
							<h2 className="text-sm font-semibold truncate" style={{ color: "var(--color-text)" }}>
								{subagentLabel || (subagentTask && subagentTask.length > 60 ? subagentTask.slice(0, 60) + "..." : subagentTask)}
							</h2>
							<p className="text-xs" style={{ color: "var(--color-text-muted)" }}>
								{isStreaming ? <UnicodeSpinner name="braille" /> : "Completed"}
							</p>
						</div>
					</>
				) : (
					<>
					<div className="min-w-0 flex-1">
						{currentSessionId ? (
							<div className="flex min-w-0 items-center gap-2">
								{agentProfile && <ProfileAvatar name={agentProfile} className="h-5 w-5" working={isStreaming} />}
								<h2
									className="text-sm font-semibold truncate"
									style={{
										color: "var(--color-text)",
									}}
									title={sessionTitle || "Untitled chat"}
								>
									{sessionTitle || "Untitled chat"}
								</h2>
								{headerBadge}
							</div>
						) : <span className="block truncate text-sm font-semibold lg:hidden">{sessionTitle || "Untitled chat"}</span>}
					</div>
					{!hideHeaderActions && (
					<div className="flex items-center gap-1 shrink-0">
						{onNewChatSession && (
							<button
								type="button"
								onClick={onNewChatSession}
								className="p-1.5 rounded-lg cursor-pointer transition-colors"
								style={{ color: "var(--color-text-muted)" }}
								title="New chat"
								aria-label="New chat"
								onMouseEnter={(e) => { (e.currentTarget as HTMLElement).style.background = "var(--color-surface-hover)"; }}
								onMouseLeave={(e) => { (e.currentTarget as HTMLElement).style.background = "transparent"; }}
							>
								<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
									<path d="M5 12h14" /><path d="M12 5v14" />
								</svg>
							</button>
						)}
						{currentSessionId && onDeleteSession && canDelete && (
							<DropdownMenu>
								<DropdownMenuTrigger
									className="p-1.5 rounded-lg cursor-pointer transition-colors"
									style={{ color: "var(--color-text-muted)" }}
									title="More options"
									aria-label="More options"
									onMouseEnter={(e) => { (e.currentTarget as HTMLElement).style.background = "var(--color-surface-hover)"; }}
									onMouseLeave={(e) => { (e.currentTarget as HTMLElement).style.background = "transparent"; }}
								>
									<svg
										width="16"
										height="16"
										viewBox="0 0 24 24"
										fill="none"
										stroke="currentColor"
										strokeWidth="2"
										strokeLinecap="round"
										strokeLinejoin="round"
									>
										<circle cx="12" cy="12" r="1" />
										<circle cx="5" cy="12" r="1" />
										<circle cx="19" cy="12" r="1" />
									</svg>
								</DropdownMenuTrigger>
								<DropdownMenuContent align="end" side="bottom">
									<DropdownMenuItem
										variant="destructive"
										onSelect={() => onDeleteSession(currentSessionId)}
									>
										<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M3 6h18" /><path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6" /><path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2" /></svg>
										Delete this chat
									</DropdownMenuItem>
								</DropdownMenuContent>
							</DropdownMenu>
						)}
					</div>
					)}
					</>
				)}
				{!hideHeaderActions && onToggleTerminal && (
					<ChatPanelTerminalButton
						onToggleTerminal={onToggleTerminal}
						open={terminalOpen}
					/>
				)}
				{headerRightSlot && <div className="flex items-center shrink-0">{headerRightSlot}</div>}
				</header>

				{/* v3: removed legacy file-scoped session tab strip — single chat session is now the source of truth */}

				<div
					ref={scrollContainerRef}
					className={`${composerStyles.transcript} min-h-0 min-w-0 flex-1 overflow-y-auto`}
					style={{
						scrollbarGutter: "stable",
						// Reserve space at the bottom so the last message can scroll
						// up above the floating input bar (which sits absolutely on
						// top of this scroll area).
						paddingBottom: showHeroState ? 0 : "var(--chat-composer-height, 140px)",
					}}
				>
				{/* Messages */}
				<div
					className={compact ? "px-3" : "px-6"}
				>
					{transcriptLoading ? (
						<ChatTranscriptSkeleton compact={compact} />
					) : (showHeroState && !mounted) ? (
						<div className={`flex items-center justify-center h-full ${compact ? "min-h-[40vh]" : "min-h-[60vh]"}`} />
					) : showHeroState ? (
						<div aria-hidden="true" />
					) : nativeGateway ? (
						<div className={`${compact ? "" : "max-w-2xl mx-auto"} py-3`}>
							{nativeChat.connection !== "connected" && <p role="status">{nativeChat.connection === "lost" ? "Gateway connection lost" : "Reconnecting to gateway…"}</p>}
							{nativeChat.olderCursor && <button type="button" disabled={nativeChat.loadingEarlier} onClick={async () => {
								const container = scrollContainerRef.current;
								const height = container?.scrollHeight ?? 0;
								const top = container?.scrollTop ?? 0;
								wantsToBePinnedRef.current = false;
								await nativeChat.loadEarlier();
								requestAnimationFrame(() => {
									if (container) container.scrollTop = top + container.scrollHeight - height;
								});
							}}>{nativeChat.loadingEarlier ? "Loading earlier messages…" : "Load earlier messages"}</button>}
							<NativeTranscript state={nativeChat.state} currentUser={currentUser} onOpenArtifact={onFilePathClick} onSendPrompt={canWrite ? (text => nativeChat.send({ text })) : undefined} userHtml={(id) => nativeChat.html.get(id)} queuedMessageIds={nativeChat.queuedMessageIds} callbacks={{
                                onCancelNotice: () => { setDeferredSlash(null); setCommandStatus(null); },
								onApproval: nativeChat.approve, onClarify: nativeChat.answerClarify,
								onSubagentTail: nativeChat.subagentTail, onSubagentSteer: nativeChat.subagentSteer,
								onSubagentInterrupt: nativeChat.subagentInterrupt, onRetry: canWrite ? nativeChat.retry : undefined,
							}} />
						</div>
					) : optimisticUserText !== null && messages.length === 0 ? (
						<div className={`${compact ? "" : "max-w-2xl mx-auto"} py-3`}>
							<div className="flex justify-end py-2">
								<div
									className="max-w-[85%] rounded-2xl px-4 py-2 text-sm whitespace-pre-wrap break-words"
									style={{
										background: "var(--color-surface-hover)",
										color: "var(--color-text)",
									}}
								>
									{optimisticUserText}
								</div>
							</div>
							<div className="py-3 min-w-0">
								<div
									className="inline-flex max-w-full items-center gap-1.5 px-1 py-1.5 dench-shimmer"
									style={{ color: "var(--color-text-muted)" }}
								>
									{/* eslint-disable-next-line @next/next/no-img-element */}
									<img src="/rebattery-workspace-icon.svg" alt="" width={14} height={14} className="rounded-sm" />
									<span className="text-xs truncate">Preparing response…</span>
								</div>
							</div>
						</div>
					) : messages.length === 0 ? (
						<div className="flex items-center justify-center h-full min-h-[60vh]">
							<div className="text-center max-w-md px-4">
								<p
									className="text-sm"
									style={{
										color: "var(--color-text-muted)",
									}}
								>
									Ask about this file
								</p>
							</div>
						</div>
					) : (
						<div
							className={`${compact ? "" : "max-w-2xl mx-auto"} py-3`}
						>
						{rawView ? (
							<pre
								className="text-xs whitespace-pre-wrap break-all font-mono p-4 rounded-xl"
								style={{ color: "var(--color-text)", background: "var(--color-surface-hover)" }}
							>
								{JSON.stringify(messages, null, 2)}
							</pre>
						) : (() => {
							// Dedupe by id: keep the LAST occurrence of each id so the most
							// recent state (e.g. streamed assistant message) wins over an
							// older copy that came in via SSE reconnect or session reload.
							const seen = new Set<string>();
							const uniqueMessages: typeof messages = [];
							for (let i = messages.length - 1; i >= 0; i--) {
								const m = messages[i];
								if (!seen.has(m.id)) {
									seen.add(m.id);
									uniqueMessages.unshift(m);
								}
							}
							return uniqueMessages.map((message, i) => {
								const author = message.role === "assistant" ? (message.metadata as { profile?: string; name?: string; memberId?: string; turnId?: string } | undefined) : undefined;
								const notice = groupKey && message.role === "user" ? noticeForRow({ role: "user", text: message.parts.map((part) => (part.type === "text" ? part.text : "")).join("") }) : null;
								if (notice) return <NoticeLine key={message.id} notice={notice} />;
								return (
									<Fragment key={message.id}>
										{author?.profile && <GroupAuthor profile={author.profile} name={author.name} />}
										<ChatMessage
											message={message}
											isStreaming={!groupKey && isStreaming && i === uniqueMessages.length - 1}
											onSubagentClick={onSubagentClick}
											onFilePathClick={onFilePathClick}
											onQuestionAnswer={handleQuestionAnswer}
											sessionId={currentSessionId}
											voicePlaybackEnabled={voicePlaybackEnabled}
											userHtmlMap={userHtmlMapRef.current}
											copyable
										/>
										{groupKey && !accessRevoked && author?.memberId && author.turnId && <GroupWorkTrace conversationKey={groupKey} memberId={author.memberId} turnId={author.turnId} />}
									</Fragment>
								);
							});
						})()}
						{groupKey && !accessRevoked && <GroupActivity key={groupKey} conversationKey={groupKey} working={groupWorking} visible={visible !== false} roster={groupWork.roster} driver={groupWork.driver} settled={groupWork.settled} lastUser={groupWork.lastUser} />}
                        {showStreamActivity && (
							<div className="py-3 min-w-0">
								<div
									className="inline-flex max-w-full items-center gap-1.5 px-1 py-1.5 dench-shimmer"
									style={{ color: "var(--color-text-muted)" }}
								>
									{/* eslint-disable-next-line @next/next/no-img-element */}
									<img src="/rebattery-workspace-icon.svg" alt="" width={14} height={14} className="rounded-sm" />
									<span className="text-xs truncate">
										{streamActivityLabel}
									</span>
								</div>
							</div>
						)}
						</div>
					)}
				</div>

				{/* Transport / attachment error display */}
				{(error || streamError || attachmentError) && (
					<div
						role="alert"
						className="px-3 py-2 flex items-center gap-2 sticky bottom-[72px] z-10"
						style={{
							background: `color-mix(in srgb, var(--color-error) 6%, var(--color-surface))`,
							borderColor: `color-mix(in srgb, var(--color-error) 18%, transparent)`,
							color: "var(--color-error)",
						}}
					>
						<svg
							width="14"
							height="14"
							viewBox="0 0 24 24"
							fill="none"
							stroke="currentColor"
							strokeWidth="2"
							strokeLinecap="round"
							strokeLinejoin="round"
							className="shrink-0"
						>
							<circle cx="12" cy="12" r="10" />
							<line
								x1="12"
								y1="8"
								x2="12"
								y2="12"
							/>
							<line
								x1="12"
								y1="16"
								x2="12.01"
								y2="16"
							/>
						</svg>
						<div className="min-w-0 flex-1 text-xs break-words">
							{(error || streamError) && (/gateway_transport_required/.test(error?.message ?? streamError ?? "")
								? <p>This chat is from an older session and can no longer send. {onChooseConversation ? <button type="button" className="underline" onClick={() => onChooseConversation()}>Start a new chat</button> : "Start a new chat or reload the page."}</p>
								: <p>{error?.message ?? streamError}</p>)}
							{attachmentError && <p>{attachmentError}</p>}
						</div>
						{attachmentError && (
							<button
								type="button"
								aria-label="Dismiss attachment error"
								onClick={dismissAttachmentError}
								className="flex h-11 w-11 shrink-0 items-center justify-center rounded-md hover:bg-[var(--color-surface-hover)] focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[var(--color-accent)] md:h-7 md:w-7"
							>
								<svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"><path d="m6 6 12 12M18 6 6 18" /></svg>
							</button>
						)}
					</div>
				)}
				</div>

				{/* Bottom fade — gradient from solid chat bg at the bottom to
				    transparent above so message text fades cleanly behind the
				    input pill instead of cutting off abruptly. */}
				{!showHeroState && (
					<div
						className="absolute inset-x-0 bottom-0 pointer-events-none z-10"
						style={{
							height: 140,
							background: "linear-gradient(to top, var(--color-main-bg) 0%, var(--color-main-bg) 35%, color-mix(in srgb, var(--color-main-bg) 60%, transparent) 70%, transparent 100%)",
						}}
					/>
				)}

				{/* One stable composer: floating on desktop, in flex flow above the phone safe area. */}
				{(
					<div
						ref={composerPositionRef}
						data-chat-composer-position=""
						data-hero={showHeroState || undefined}
						data-compact={compact || undefined}
						className={`${composerStyles.position} ${compact ? "px-3 py-2" : "px-3 pb-3 pt-3 @md:px-6 @md:pb-5"} absolute inset-x-0 bottom-0 z-20 pointer-events-none`}
					>
						<div className={`${compact ? "" : "max-w-[720px] mx-auto"} pointer-events-auto relative`}>
							{showHeroState && mounted && <h1 className="font-bookerly font-medium mb-2 md:mb-3 text-center px-4" style={{ color: "var(--color-text)", fontSize: "clamp(1.5rem, 3.5cqw + 0.85rem, 3rem)", letterSpacing: "-0.03em" }}>{greeting}</h1>}
							{/* Scroll to bottom button — anchored above this pill so it
							    moves up with the queue when the pill grows. */}
							{showScrollButton && (
								<div className="absolute inset-x-0 -top-10 flex justify-center pointer-events-none z-30">
									<button
										type="button"
										onClick={() => scrollToBottom()}
										className="pointer-events-auto w-8 h-8 rounded-full flex items-center justify-center shadow-md border transition-colors"
										style={{
											background: "var(--color-surface)",
											borderColor: "var(--color-border)",
											color: "var(--color-text-muted)",
										}}
										title="Scroll to bottom"
									>
										<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
											<path d="M12 5v14" />
											<path d="m19 12-7 7-7-7" />
										</svg>
									</button>
								</div>
							)}
							<div key="ordinary-composer">{inputBarContainer(handleInputDragOver, handleInputDragLeave, handleInputDrop)}</div>
							{showHeroState && mounted && <HeroSuggestions compact={!!compact} onPromptClick={handlePromptClick} />}
						</div>
					</div>
				)}

				</div>
		);
	},
);
