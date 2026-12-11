import { GOAL_CONTINUATION } from './goal'

/**
 * Hermes writes system events (finished background subagents, watcher pings, resumes, steers, model switches)
 * as `user` rows. They are not the user's words and must not render as the user's bubble.
 */
export type NoticeKind = 'delegation' | 'notification' | 'resume' | 'steer' | 'model' | 'process' | 'invite' | 'goal' | 'mail' | 'system'
export interface Notice { kind: NoticeKind; text: string; details?: string; tone?: 'error'; key?: string; pending?: boolean }

const KINDS: Record<string, NoticeKind> = {
  async_delegation_complete: 'delegation', internal_notification: 'notification', auto_continue: 'resume', steer: 'steer', model_switch: 'model', background_process: 'process', process_complete: 'process',
}
const FALLBACK: Record<NoticeKind, string> = {
  delegation: 'A background task finished', notification: 'Background update', resume: 'Hermes resumed an interrupted turn', steer: 'You steered the agent', model: 'Model changed', process: 'Background process update', invite: 'An agent was invited into this chat', goal: 'Continued toward the goal', mail: 'Received mail', system: 'System note',
}
/** Hermes wraps a mid-turn steer in an out-of-band marker; only the user's words matter. */
const OOB_OPEN = /^\s*\[OUT-OF-BAND USER MESSAGE[^\]\n]*\]\s*/
const OOB_CLOSE = /\s*\[\/OUT-OF-BAND USER MESSAGE\]\s*$/
/** The CRM labels the sender (`[User: Name <email>]`) inside the steer; it is not the user's words. */
const SENDER_LABEL = /^\[User: [^\n\]]*\]\s*/
export const stripSteerEnvelope = (text: string): string => text.replace(OOB_OPEN, '').replace(OOB_CLOSE, '').trim().replace(SENDER_LABEL, '')
/** The user's own words in a steer row: envelope and appended process results removed. */
export const steerOwnText = (text: string): string => { if (!OOB_OPEN.test(text)) return text; const body = stripSteerEnvelope(text); const tail = PROCESS_TAIL.exec(`\n${body}`); return tail ? body.slice(0, Math.max(0, tail.index - 1)).trim() : body }
/** A steer can arrive carrying finished background-process results; those are not the user's words. */
export const PROCESS_TAIL = /\n+(?:\[?IMPORTANT: (\d+) background processes? completed\.[^\n]*Treat these results as one batch|\[IMPORTANT: Background process \S+ )/
/** Hermes appends image staging lines to the end of the persisted prompt; the CRM never sent them. */
const TRAILING_STAGED_IMAGES = /(?:\n[ \t]*(?:@image:\S+|\[User attached image:[^\]]*\]|\[(?:screenshot|image|photo)\]))+[ \t]*$/
/** The exact withSender shape buildAgentMessage writes: a label line, then a blank line. */
const SENDER_BLOCK = /^\[User: [^\n\]]*\]\n\n/
/** Agent-only blocks buildAgentMessage prepends; an older server may leave them in the stored row. */
function stripAgentHead(text: string): string {
  const sender = SENDER_BLOCK.exec(text)
  if (sender) { return text.slice(sender[0].length) }
  const context = /^\[Context: workspace (?:file|directory) '[^'\n]*'\]\n\n/.exec(text)
  if (context) { return text.slice(context[0].length) }
  const table = /^\[Selected table (?:rows|cells): [^\n]*\]\n\n/.exec(text)
  if (!table) { return text }
  const lines = text.slice(table[0].length).split('\n')
  let index = /^\d+ rows?(?: x \d+ columns?)? selected\.$/.test(lines[0] ?? '') ? 1 : 0
  if (lines[index]?.startsWith('Columns: ')) { index++ }
  while (/^- row \d+ \(/.test(lines[index] ?? '') || /^- \.\.\.\d+ more selected /.test(lines[index] ?? '')) { index++ }
  return lines.slice(index).join('\n')
}
/**
 * One key for both sides of a prompt match: the words the CRM sent and the metadata the CRM and
 * Hermes unambiguously inject around them. Only injected shapes are removed, so a user quoting
 * `[User: ...]`, `@image:` or a screenshot marker mid-message keeps their own words.
 */
export function promptKey(text: string): string {
  let value = OOB_OPEN.test(text) ? steerOwnText(text) : text
  for (let pass = 0; pass < 4; pass++) {
    const before = value
    value = stripAgentHead(value)
    if (value === before) { break }
  }
  value = value.replace(TRAILING_STAGED_IMAGES, '')
  return value.replace(/\s+/g, ' ').trim()
}
/** First line of an /invite handoff, written by inviteHandoff in hermes-native.ts. */
export const INVITE_HEAD = /^\[ROOM INVITE host=(\S+) session=(\S+) invitee=(\S+)\]\n/
/** Dispatcher wake-up for mail on a thread an agent owns (scripts/mail_dispatch): `[mail] A new email on a thread you own: "Subject" from a@b.c.` */
export const MAIL_WAKE = /^\s*\[mail\] (?:A new email|(\d+) new emails) on a thread you own(?:: "([^"\n]*)"(?: from ([^\s\n]+?))?)?(?:\.(?:\s|$)|\n)/
/**
 * Hermes injects other bracketed scaffolding as `user` rows with no display_kind (older rows, gateway and CLI paths).
 * First match wins; each is a prefix so a user quoting the text mid-message stays a user bubble.
 */
const SYSTEM_RULES: Array<[RegExp, NoticeKind, string]> = [
  [/^\[Your active task list was preserved across context compression\]/, 'system', 'Task list carried across context compaction'],
  [/^\[(?:CONTEXT COMPACTION|CONTEXT SUMMARY|PRIOR CONTEXT)\b/, 'system', 'Earlier context was compacted'],
  [/^\[Note: Some earlier conversation turns have been compacted/, 'system', 'Earlier context was compacted'],
  [/^\[Skills pruned during compression/, 'system', 'Skills pruned during compaction'],
  [/^\[System note: (?:Your|The) previous turn (?:was|in this session was) interrupted|^\[System note: A new message has arrived|^\[System: Continue now|^\[System: Your previous (?:response|tool call)|^\[System: The previous response was (?:truncated|cut off)|^\[System: the previous turn ended UNFINISHED/, 'resume', ''],
  [/^\[(?:System: The active model for this chat has changed|Note: model was just switched|Note: the (?:one-turn|session) model override)/, 'model', ''],
  [/^\[System: The user has (?:changed|cleared) the assistant's personality/, 'system', 'Personality changed'],
  [/^\[IMPORTANT: \d+ background subagent delegations/, 'delegation', ''],
  [/^\[IMPORTANT: \d+ background process results arrived/, 'process', ''],
  [/^\[IMPORTANT: MCP servers have been reloaded/, 'system', 'Tools reloaded'],
  [/^\[(?:SYSTEM NOTICE|System note: (?:The user's previous session was stopped|This (?:\w+) had an earlier Hermes session|plugin \S+ was installed|the language server reported))/, 'system', ''],
  [/^\[System: (?:This conversation is now being answered on a different interface|The skills available in this conversation changed|You edited code in this turn)/, 'system', ''],
  [/^\[(?:System|System note|SYSTEM)(?::|\])/, 'system', ''],
]
const systemRule = (text: string) => SYSTEM_RULES.find(([re]) => re.test(text))
const clip = (text: string, max = 140) => { const line = text.replace(/\s+/g, ' ').trim(); return line.length > max ? `${line.slice(0, max - 1)}…` : line }
const readMetadata = (value: unknown): Record<string, unknown> => {
  if (typeof value === 'string') { try { const parsed = JSON.parse(value); return parsed && typeof parsed === 'object' ? parsed : {} } catch { return {} } }
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}
/** Typed rows use Hermes' display_kind and display_text; untyped legacy rows are recognised by their prefix. */
export function noticeForRow(row: { role: string; displayKind?: string | null; displayMetadata?: unknown; text?: string }): Notice | null {
  if (row.role !== 'user') return null
  const text = row.text ?? ''
  const typed = row.displayKind ? KINDS[row.displayKind] : undefined
  const legacy = !typed && /^\[ASYNC DELEGATION BATCH COMPLETE/.test(text) ? 'delegation' : undefined
  const invite = !typed && !legacy && INVITE_HEAD.test(text) ? 'invite' as const : undefined
  const goal = !typed && !legacy && !invite && GOAL_CONTINUATION.test(text) ? 'goal' as const : undefined
  const mail = !typed && !legacy && !invite && !goal && MAIL_WAKE.test(text) ? 'mail' as const : undefined
  const process = !typed && !legacy && !invite && !goal && !mail && /^\[IMPORTANT: (?:Background process \S+|\d+ background processes? completed)/.test(text) ? 'process' as const : undefined
  const wrapped = !typed && !legacy && !invite && !goal && !mail && !process && OOB_OPEN.test(text) ? 'steer' as const : undefined
  const sys = !typed && !legacy && !invite && !goal && !mail && !process && !wrapped ? systemRule(text.trimStart()) : undefined
  const kind = typed ?? legacy ?? invite ?? goal ?? mail ?? process ?? wrapped ?? sys?.[1]
  if (!kind) return null
  const display = typeof readMetadata(row.displayMetadata).display_text === 'string' ? String(readMetadata(row.displayMetadata).display_text) : ''
  let summary = display
  if (!summary && kind === 'delegation') {
    const task = /--- [^\n]*TASK \d+\/\d+: ([^\n]*?) \(status=(\w+)/.exec(text)
    if (task) summary = `Subagent task ${task[2] === 'completed' ? 'completed' : task[2]}: ${task[1]}`
  }
  if (!summary && kind === 'process') {
    const batch = /^\[IMPORTANT: (\d+) background processes? completed/.exec(text)
    if (batch) summary = `${batch[1]} background processes completed`
    const head = /^\[IMPORTANT: Background process (\S+) ([^\n(]*?)(?: \(exit code (-?\d+)\))?\.?\n/.exec(text)
    const command = /^Command: ([^\n]*)/m.exec(text)?.[1]
    if (!batch && head) summary = `Background process ${head[2].trim()}${head[3] && head[3] !== '0' ? ` (exit ${head[3]})` : ''}${command ? `: ${command}` : ''}`
  }
  if (!summary && kind === 'goal') {
    const gate = GOAL_CONTINUATION.exec(text)?.[1]
    summary = gate ? `Continued toward the goal · ${gate}` : 'Continued toward the goal'
  }
  if (!summary && kind === 'invite') {
    const head = INVITE_HEAD.exec(text)
    if (head) summary = `Invited ${head[3]} · from ${head[1]} chat`
  }
  if (!summary && kind === 'mail') {
    const m = MAIL_WAKE.exec(text)
    const count = m?.[1] ? `${m[1]} emails` : 'mail'
    if (m) summary = `Received ${count}${m[2] ? `: ${m[2]}` : ''}${m[3] ? ` from ${m[3]}` : ''}`
  }
  if (!summary && sys) summary = sys[2] || (kind !== 'system' ? '' : (/^\[(?:System(?: note)?:? ?|SYSTEM NOTICE[^\]]*?\]? ?)/.test(text.trimStart()) ? clip(text.trimStart().replace(/^\[(?:System(?: note)?:|SYSTEM NOTICE\s*—)\s*/, '').replace(/\]\s*$/, '')) : ''))
  if (!summary && kind === 'delegation' && /^\[IMPORTANT: (\d+) background subagent/.test(text)) summary = `${/^\[IMPORTANT: (\d+)/.exec(text)?.[1]} background tasks finished`
  if (!summary && kind === 'process') { const fold = /^\[IMPORTANT: (\d+) background process results/.exec(text); if (fold) summary = `${fold[1]} background processes completed` }
  // A steer row's text is the user's own instruction: show it, not a generic label.
  const steerFull = kind === 'steer' ? stripSteerEnvelope(text) : ''
  const tail = PROCESS_TAIL.exec(`\n${steerFull}`)
  const steerText = tail ? steerFull.slice(0, Math.max(0, tail.index - 1)).trim() : steerFull
  if (steerText) summary = `Steered: ${steerText}`
  else if (tail) { const count = tail[1] ? Number(tail[1]) : 1; summary = `${count} background process${count === 1 ? '' : 'es'} completed` }
  const details = kind === 'invite' ? text.replace(INVITE_HEAD, '').trim() : kind === 'steer' ? (steerFull.length > 140 || steerFull.includes('\n') ? steerFull : '') : text.trim() ? text : ''
  return { kind: kind === 'steer' && !steerText && tail ? 'process' : kind, text: clip(summary || FALLBACK[kind]), ...(details ? { details } : {}) }
}
