import { noticeForRow } from './notice'
import { capResult } from './result-cap'
import { asRecord, stringValue, type ErrorSurface, type EventPayload } from './events'
import { initialState, toolError, type ChatMessage, type ChatState, type ReducerContext, type Segment } from './reducer'
import { applyTodos } from './todos'
import type { MessageHtmlRow } from './html-map'
import type { RpcMethods } from '../../vendor/hermes-gateway/gateway-events'
import { reduceSubagents } from './subagents'
import type { GoalSnapshot } from './goal'

export interface SnapshotRow {
  /** Row time in milliseconds when the history source provides it. */
  timestamp?: number
  displayKind?: string; displayMetadata?: unknown
  id: string; role: string; text?: string; content?: string
  parts?: Record<string, unknown>[]; profile?: string; name?: string
  pending?: 'inflight' | 'queued'; clientMessageId?: string
  /** Who wrote a user prompt, when the stored prompt was labelled. */
  sender?: { name: string; email?: string }
}
export interface SnapshotInflight {
  assistant: string; streaming: boolean; user: string; error?: string; status?: string
  recoverable?: boolean; error_surface?: ErrorSurface | null
}
/** Wire contract shared by the endpoint and the native ChatPanel hook. */
export interface GatewayChatSnapshot {
  usage?: ChatState['usage']
  gateway?: 'connected' | 'unavailable'
  key: string
  subscriptionId?: string
  olderCursor?: string | null
  /** The live turn's user row exists but is older than this page of messages. */
  inflightBeforeWindow?: boolean
  /** `access` is server-issued; validate with parseConversationAccess before granting anything. */
  conversation: { id: string; profile: string; title: string; source?: string; working: boolean; access?: unknown }
  messages: SnapshotRow[]; running: boolean; inflight?: SnapshotInflight | null
  queued?: { user: string; count?: number } | null
  pendingRequests: { id: string | number; requestId?: string; method: string; params: Record<string, unknown> }[]
  todo_state?: { todos: unknown; revision: number } | null
  generation: number; seq: number | null; html?: MessageHtmlRow[]
  subagents?: RpcMethods['subagent.list']['result']['subagents']
  /** The chat's standing goal (Hermes /goal), live or persisted; null when none. */
  goal?: GoalSnapshot | null
}
export interface SourcedMessage extends ChatMessage {
  source?: 'durable' | 'live' | 'optimistic' | 'queued'
  clientIds?: string[]
  recoverable?: boolean
  /** Whole-turn live buffer before persisted text was removed; steer reconciliation needs it. */
  stream?: string
}
export interface SnapshotChatState extends ChatState { messages: SourcedMessage[] }
export const normalizeMessageText = (text: string): string => text.replace(/\s+/g, ' ').trim()

const parseMetadata = (value: unknown): Record<string, unknown> => {
  if (typeof value !== 'string') return asRecord(value)
  try { return asRecord(JSON.parse(value)) } catch { return {} }
}
function rowMessage(row: SnapshotRow): SourcedMessage | null {
  if (row.role !== 'user' && row.role !== 'assistant') return null
  const at = Number(row.timestamp) > 0 ? Number(row.timestamp) : 0
  const segments: Segment[] = []
  for (const [index, part] of (row.parts ?? []).entries()) {
    const id = `${row.id}:part:${index}`
    if (part.type === 'text' || part.type === 'reasoning') {
      segments.push({ type: part.type, id, text: stringValue(part.text), startedAt: at, completedAt: at })
    } else if (part.type === 'tool-invocation') {
      const tool = { ...asRecord(part.toolInvocation), ...part }
      const error = toolError(tool)
      segments.push({ type: 'tool', id, toolId: stringValue(tool.toolCallId) || id,
        name: stringValue(tool.toolName) || 'tool', args: asRecord(tool.args),
        ...(Object.hasOwn(tool, 'result') ? { result: capResult(tool.result) } : {}),
        error, status: error ? 'error' : Object.hasOwn(tool, 'result') ? 'done' : 'running',
        startedAt: at, ...(Object.hasOwn(tool, 'result') ? { completedAt: at } : {}) })
    }
  }
  if (!segments.some(segment => segment.type === 'text') && (row.text || row.content)) {
    segments.push({ type: 'text', id: `${row.id}:text`, text: row.text || row.content || '', startedAt: at, completedAt: at })
  }
  const rowId = Number(row.id)
  // Hermes closes a failed turn with a boundary row; show it as the turn's error, not as assistant prose.
  if (row.role === 'assistant' && row.displayKind === 'failed_turn') {
    const meta = parseMetadata(row.displayMetadata)
    const surface = asRecord(meta.error_surface)
    return { id: row.id, role: 'assistant', source: 'durable', segments: [], startedAt: at, completedAt: at, pending: false, status: 'error',
      error: [stringValue(meta.error), row.text || row.content || ''].filter(Boolean).join('\n'),
      error_surface: typeof surface.code === 'string' ? surface as unknown as ErrorSurface : null,
      ...(Number.isSafeInteger(rowId) && rowId > 0 ? { rowId } : {}) }
  }
  const notice = noticeForRow({ role: row.role, displayKind: row.displayKind, displayMetadata: row.displayMetadata, text: row.text || row.content })
  return { id: row.id, ...(notice ? { notice } : {}), role: row.role, source: row.pending === 'queued' ? 'queued' : 'durable', segments, startedAt: at, completedAt: at,
    clientIds: row.clientMessageId ? [row.clientMessageId] : undefined,
    ...(row.role === 'user' && row.sender ? { sender: row.sender } : {}),
    pending: Boolean(row.pending), status: 'complete', ...(Number.isSafeInteger(rowId) && rowId > 0 ? { rowId } : {}) }
}
function prompt(id: string, text: string, source: 'live' | 'queued'): SourcedMessage {
  return { id, role: 'user', source, startedAt: 0, pending: source === 'queued',
    segments: [{ id: `${id}:text`, type: 'text', text, startedAt: 0 }] }
}
/**
 * Hermes persists each model call of a running turn as it finishes, but the live
 * buffer (`inflight.assistant`) keeps every streamed character of the whole turn.
 * Rendering both shows earlier narration twice and buries the running tool under
 * a stale copy. Keep only what no persisted row of this turn already shows.
 */
export function unpersistedStream(stream: string, persisted: readonly string[]): string {
  let rest = stream
  for (const text of persisted.map(value => value.trim()).filter(Boolean)) {
    const head = rest.trimStart()
    if (head.startsWith(text)) { rest = head.slice(text.length); continue }
    const at = rest.indexOf(text)
    if (at >= 0) rest = rest.slice(at + text.length)
  }
  return rest.trim() ? rest.replace(/^\s+/, '') : ''
}
/** Durable history is always replaced, never appended (including compaction). */
export function stateFromSnapshot(snapshot: GatewayChatSnapshot, ctx: ReducerContext): SnapshotChatState {
  const state: SnapshotChatState = { ...initialState(snapshot.conversation.id), storedSessionId: snapshot.conversation.id,
    generation: snapshot.generation, watermark: snapshot.seq ?? -1,
    messages: snapshot.messages.flatMap(row => { const message = rowMessage(row); return message ? [message] : [] }),
    usage: snapshot.usage ?? null, goal: snapshot.goal ?? null,
    busy: snapshot.running, live: snapshot.running, adoptedRunningTurn: snapshot.running }
  const inflight = snapshot.inflight
  if (inflight) {
    if (inflight.user && !snapshot.inflightBeforeWindow && !snapshot.messages.some(row => row.pending === 'inflight')) {
      state.messages.push(prompt(`${snapshot.key}:inflight:user`, inflight.user, 'live'))
    }
    const failed = Boolean(inflight.error || inflight.status === 'error')
    // The live turn starts at the flagged user row; an auto-continue or steer turn has no prompt of its own.
    const flagged = state.messages.findIndex(message => message.role === 'user' && snapshot.messages.some(row => row.id === message.id && row.pending === 'inflight'))
    // A turn older than the page window owns every row in it.
    const turnStart = flagged >= 0 ? flagged : snapshot.inflightBeforeWindow ? -1 : inflight.user ? state.messages.length : state.messages.findLastIndex(message => message.role === 'user')
    const persisted = state.messages.slice(turnStart + 1).filter(message => message.role === 'assistant' && !message.notice)
      .flatMap(message => message.segments.flatMap(segment => segment.type === 'text' ? [segment.text] : []))
    const assistant = unpersistedStream(inflight.assistant ?? '', persisted)
    if (assistant || inflight.streaming || failed) {
      const id = `${snapshot.key}:inflight:assistant`
      state.messages.push({ id, role: 'assistant', source: 'live', startedAt: 0, ...(inflight.assistant ? { stream: inflight.assistant } : {}),
        segments: assistant ? [{ id: `${id}:text`, type: 'text', text: assistant, startedAt: 0,
          ...(!inflight.streaming || failed ? { completedAt: 0 } : {}) }] : [],
        pending: inflight.streaming && !failed, ...(!inflight.streaming || failed ? { completedAt: 0 } : {}),
        ...(failed ? { status: 'error', error: inflight.error || 'Turn failed', partial: Boolean(inflight.assistant),
          recoverable: inflight.recoverable, error_surface: inflight.error_surface } : {}) })
      if (inflight.streaming && !failed) state.streamId = id
      state.sawAssistantPayload = Boolean(inflight.assistant)
    }
  }
  // Queue rows persist immediately, but belong after the current live response.
  const queuedRows = state.messages.filter(message => message.source === 'queued')
  state.messages = [...state.messages.filter(message => message.source !== 'queued'), ...queuedRows]
  if (snapshot.queued?.user && !snapshot.messages.some(row => row.pending === 'queued')) state.messages.push(prompt(`${snapshot.key}:queued:user`, snapshot.queued.user, 'queued'))
  state.pendingRequests = snapshot.pendingRequests.flatMap(request => {
    const kind = request.method === 'approval' || request.method === 'approval.pending' ? 'approval'
      : request.method === 'clarify' ? 'clarify' : null
    return kind ? [{ id: request.id, requestId: request.requestId, kind, payload: request.params as EventPayload } as const] : []
  })
  state.needsInput = state.pendingRequests.length > 0
  state.awaitingResponse = snapshot.running && !state.sawAssistantPayload
  if (snapshot.todo_state) state.todos = applyTodos(state.todos, snapshot.todo_state, ctx.now())
  for (const child of snapshot.subagents ?? []) state.subagents = reduceSubagents(state.subagents, 'subagent.start', child, ctx.now())
  return state
}
