import {
	formatTableSelectionContext,
	type TableSelectionContext,
} from "@/lib/table-selection";

/**
 * Workspace context attached to a chat message in addition to the user's
 * typed text. The client sends this as a separate body field on POST /api/chat
 * so these agent-only signals (`[Context: ...]`, `[Selected table ...]`)
 * never get baked into the persisted user message — that's what produced
 * ugly chat titles in the sidebar like `[Context: workspace file 'company']`.
 *
 * Note that `[Attached files: ...]` is intentionally NOT here: it stays in
 * the user message text because chat-message.tsx parses that prefix to
 * render the AttachedFilesCard. The session-title cleaner strips it.
 *
 * Each field is optional — clients only include a piece when it should
 * actually be announced to the agent on this turn (e.g. `filePath` is
 * omitted on subsequent turns once the path was already announced).
 */
export type WorkspaceContext = {
	/** Path of the active workspace file/directory the user is viewing. */
	filePath?: string;
	/** True when `filePath` is a directory or virtual surface (~crm/...). */
	isDirectory?: boolean;
	/** Snapshot of selected table rows/cells, formatted into prompt text. */
	tableSelection?: TableSelectionContext;
};

/**
 * Build the prompt the agent actually sees, by prepending the same
 * bracketed metadata blocks the client used to assemble inline. Order
 * matches the legacy client implementation so behavior is identical from
 * the agent's perspective.
 *
 * `[Attached files: ...]` (when present) is already in `userText`; this
 * helper only layers on the agent-only prefixes from `workspaceContext`.
 */
const ATTACHED_FILES_BLOCK = /\[Attached files: ([^\]]*)\]/;

/**
 * Uploads land at workspace-relative `assets/...`, but the agent runs elsewhere, so it can't open
 * them (PDFs and other non-images never reach it any other way). Give it absolute paths.
 */
function absolutizeAttachedFiles(text: string, workspacePrefix: string): string {
	const root = workspacePrefix.replace(/\/+$/, "");
	return text.replace(ATTACHED_FILES_BLOCK, (_block, list: string) => `[Attached files: ${list
		.split(", ")
		.map((path) => (path.startsWith("/") || path.startsWith("~") || !path.trim() ? path : `${root}/${path}`))
		.join(", ")}]`);
}

function relativizeAttachedFiles(text: string, workspacePrefix: string): string {
	const lead = `${workspacePrefix.replace(/\/+$/, "")}/`;
	return text.replace(ATTACHED_FILES_BLOCK, (_block, list: string) => `[Attached files: ${list
		.split(", ")
		.map((path) => (path.startsWith(lead) ? path.slice(lead.length) : path))
		.join(", ")}]`);
}

export function buildAgentMessage(args: {
	userText: string;
	workspaceContext?: WorkspaceContext;
	/** Optional workspace-root prefix (e.g. /home/ubuntu/.openclaw/work). */
	workspacePrefix?: string | null;
	/** The logged-in CRM user, so agents can tell apart people sharing one conversation. */
	sender?: { displayName: string; email: string } | null;
}): string {
	const { userText, workspaceContext, workspacePrefix, sender } = args;
	let message = workspacePrefix ? absolutizeAttachedFiles(userText, workspacePrefix) : userText;

	const ctx = workspaceContext;
	if (!ctx) {
		return withSender(message, sender);
	}

	if (ctx.filePath) {
		const label = ctx.isDirectory ? "directory" : "file";
		// Apply the workspace prefix to relative paths only — both files and
		// real workspace directories benefit from the absolute path, but:
		//   - virtual surfaces like `~crm/people`, `~cloud`, `~skills` are
		//     handled by tool routing on the agent side and would become
		//     nonsensical paths if we prefixed them (`<wsRoot>/~crm/people`).
		//   - already-absolute paths must not be double-prefixed.
		// The legacy server regex only matched `workspace file '...'` so
		// directories used to silently slip through unprefixed; this is the
		// path-shape-aware version that does the right thing for both.
		const isVirtual = ctx.filePath.startsWith("~");
		const isAbsolute = ctx.filePath.startsWith("/");
		const shouldPrefix = workspacePrefix && !isVirtual && !isAbsolute;
		const fullPath = shouldPrefix
			? `${workspacePrefix}/${ctx.filePath}`
			: ctx.filePath;
		message = `[Context: workspace ${label} '${fullPath}']\n\n${message}`;
	}

	if (ctx.tableSelection) {
		message = `${formatTableSelectionContext(ctx.tableSelection)}\n\n${message}`;
	}

	return withSender(message, sender);
}

const SENDER_BLOCK = /^\[User: [^\n\]]*\]\n\n/;

/** Label who wrote the message; always the outermost prefix so it strips at offset zero. */
export function withSender(message: string, sender?: { displayName: string; email: string } | null): string {
	if (!sender) {return message;}
	const clean = (value: string) => value.replace(/[\r\n\[\]<>]+/g, " ").trim();
	const name = clean(sender.displayName);
	const email = clean(sender.email);
	const label = name && email ? `${name} <${email}>` : name || email;
	return label ? `[User: ${label}]\n\n${message}` : message;
}

/** Read back the label written by withSender, for rendering who sent a stored prompt. */
export function parseSender(text: string): { displayName: string; email: string } | null {
	const match = /^\[User: ([^\n\]]*)\]\n\n/.exec(text);
	if (!match) {return null;}
	const labelled = /^(.*?)\s*<([^<>]*)>$/.exec(match[1].trim());
	return labelled ? { displayName: labelled[1].trim(), email: labelled[2].trim() } : { displayName: match[1].trim(), email: "" };
}

/** Undo only the agent-only blocks emitted by buildAgentMessage; preserve attachment cards. */
export function stripAgentMessageContext(text: string, workspacePrefix?: string | null): string {
	let remaining = (workspacePrefix ? relativizeAttachedFiles(text, workspacePrefix) : text).replace(SENDER_BLOCK, "");
	// Match the generated header, count, columns and preview lines, only at offset zero.
	const table = /^\[Selected table (rows|cells): [^\n]+\]\n\d+ rows?(?: x \d+ columns?)? selected\.\nColumns: [^\n]*(?:\n- (?:row \d+ \([^\n]*|\.\.\.\d+ more selected (?:rows|cells)))*\n\n/;
	remaining = remaining.replace(table, "");
	return remaining.replace(/^\[Context: workspace (?:file|directory) '[^\n]*'\]\n\n/, "");
}
