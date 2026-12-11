import { describe, expect, it } from 'vitest'
import { applyLive, applySnapshot, expireSubmissions, initialReconcileState, markSteerPending, placeSteer, settleSubmission, submitOptimistic } from './reconcile'
import { messageText } from './reducer'
import type { GatewayChatSnapshot } from './snapshot'

/**
 * A long, busy chat keeps rebuilding its transcript from snapshots while prompts, steers and
 * subagent output land out of order. These cover the states where a submission used to outlive
 * its turn and get re-appended under newer output.
 */
const clock = { now: 1_000_000 }
const ctx = { now: () => clock.now, id: (() => { let id = 0; return () => `live-${++id}` })() }
const snapshot = (extra: Partial<GatewayChatSnapshot> = {}): GatewayChatSnapshot => ({
  key: 'k', conversation: { id: 's', profile: 'p', title: '', working: false },
  messages: [], running: false, pendingRequests: [], generation: 2, seq: 10, ...extra,
})
const initial = () => initialReconcileState('s', 'k')
const sent = (state: ReturnType<typeof initial>, clientId: string, text: string) => settleSubmission(submitOptimistic(state, { clientId, text }), clientId, clock.now)
const userTexts = (state: ReturnType<typeof initial>) => state.messages.filter(message => message.role === 'user').map(messageText)
const history = [
  { id: '1', role: 'user', text: 'old task', timestamp: 100 },
  { id: '2', role: 'assistant', text: 'old answer', timestamp: 200 },
]

describe('prompt hydration ordering', () => {
  it('keeps a prompt above the reasoning produced after it when its durable row carries the CRM sender label', () => {
    const prompt = 'I did not want to go so down. My big concern is that we adopted ReBatteryMail'
    let state = sent(initial(), 'a', prompt)
    // The stored row keeps the `[User: Name <email>]` label the CRM writes before a prompt.
    state = applySnapshot(state, snapshot({ seq: 11, running: true, messages: [
      { id: '1', role: 'user', text: `[User: Ari <ari@rebattery.io>]\n\n${prompt}`, timestamp: 900_100 },
      { id: '2', role: 'assistant', parts: [{ type: 'reasoning', text: 'The lead is in the queue for ReBatteryMail' }], timestamp: 901_000 },
      { id: '3', role: 'assistant', text: 'Checking the mail worker', timestamp: 902_000 },
    ] }), 0, ctx)
    expect(state.messages.map(message => message.id)).toEqual(['1', '2', '3'])
    expect(state.messages.filter(message => message.role === 'user')).toHaveLength(1)
    expect(state.optimistic).toEqual([])
    // A later snapshot must not move it back down.
    state = applySnapshot(state, snapshot({ seq: 12, running: true, messages: [
      { id: '1', role: 'user', text: `[User: Ari <ari@rebattery.io>]\n\n${prompt}`, timestamp: 903_100 },
      { id: '2', role: 'assistant', parts: [{ type: 'reasoning', text: 'The lead is in the queue for ReBatteryMail' }], timestamp: 904_000 },
      { id: '3', role: 'assistant', text: 'Checking the mail worker', timestamp: 905_000 },
      { id: '4', role: 'assistant', text: 'The queue is empty', timestamp: 906_000 },
    ] }), 0, ctx)
    expect(state.messages.at(-1)?.role).toBe('assistant')
    expect(messageText(state.messages.at(-1)!)).toBe('The queue is empty')
  })

  it('keeps a still-pending prompt directly under the row it was composed after', () => {
    let state = applySnapshot(initial(), snapshot({ running: true, inflight: { user: 'start', assistant: '', streaming: true }, messages: [
      { id: '1', role: 'user', text: 'start', pending: 'inflight', timestamp: 100 },
    ] }), 0, ctx)
    state = submitOptimistic(state, { clientId: 'a', text: 'new instruction' })
    state = applyLive(state, [{ type: 'reasoning.delta', seq: 11, payload: { text: 'Thinking about the old task' } }], ctx)
    // The turn's own rows are already durable but this prompt's row is not in the page yet.
    state = applySnapshot(state, snapshot({ seq: 12, running: true, inflight: { user: 'start', assistant: '', streaming: true }, messages: [
      { id: '1', role: 'user', text: 'start', pending: 'inflight', timestamp: 100 },
      { id: '2', role: 'assistant', parts: [{ type: 'reasoning', text: 'Thinking about the old task' }], timestamp: 600 },
    ] }), 0, ctx)
    expect(state.messages.map(message => message.id)).toEqual(['1', 'a', '2', 'k:inflight:assistant'])
    expect(state.optimistic.map(item => item.clientId)).toEqual(['a'])
  })

  it('removes a resolved submission from the optimistic list so it cannot be replayed later', () => {
    let state = sent(initial(), 'a', 'hello')
    state = applySnapshot(state, snapshot({ messages: [{ id: '1', role: 'user', text: 'hello', timestamp: 200 }] }), 0, ctx)
    expect(state.optimistic).toEqual([])
    expect(state.messages.map(message => message.id)).toEqual(['1'])
  })
})

describe('what may end a submission', () => {
  it('drops a settled prompt whose turn started and finished without persisting it', () => {
    let state = applySnapshot(initial(), snapshot({ messages: history }), 0, ctx)
    state = sent(state, 'a', 'never reached the agent')
    // A newer prompt took the turn and the chat is idle again: this one is not coming back.
    state = applySnapshot(state, snapshot({ seq: 11, messages: [...history,
      { id: '3', role: 'user', text: 'another prompt', timestamp: 900 },
      { id: '4', role: 'assistant', text: 'another answer', timestamp: 950 },
    ] }), 0, ctx)
    expect(state.messages.map(message => message.id)).toEqual(['1', '2', '3', '4'])
    expect(userTexts(state)).toEqual(['old task', 'another prompt'])
    expect(state.optimistic).toEqual([])
  })

  it('prunes a settled steer whose interrupted turn never stored it', () => {
    let state = applySnapshot(initial(), snapshot({ running: true, inflight: { user: 'start', assistant: '', streaming: true }, messages: [
      { id: '1', role: 'user', text: 'start', pending: 'inflight', timestamp: 100 },
    ] }), 0, ctx)
    state = sent(state, 's', 'have a subagent do this man')
    state = markSteerPending(state, 's')
    state = applyLive(state, [{ type: 'client.interrupt', seq: 11 }], ctx)
    state = applySnapshot(state, snapshot({ seq: 12, running: false, messages: [
      { id: '1', role: 'user', text: 'start', timestamp: 100 },
      { id: '2', role: 'assistant', text: 'stopped', timestamp: 200 },
      { id: '3', role: 'user', text: 'next task', timestamp: 900 },
      { id: '4', role: 'assistant', text: 'working on it', timestamp: 950 },
    ] }), 0, ctx)
    expect(userTexts(state)).toEqual(['start', 'next task'])
    expect(state.messages.map(message => message.id)).toEqual(['1', '2', '3', '4'])
  })

  it('never drops a prompt whose POST has not settled, even across an idle snapshot', () => {
    let state = applySnapshot(initial(), snapshot({ messages: history }), 0, ctx)
    state = submitOptimistic(state, { clientId: 'a', text: 'still posting' })
    clock.now += 10 * 60_000
    state = applySnapshot(state, snapshot({ seq: 11, messages: [...history, { id: '3', role: 'assistant', text: 'unrelated', timestamp: 300 }] }), 0, ctx)
    expect(state.optimistic.map(item => item.clientId)).toEqual(['a'])
    expect(userTexts(state)).toEqual(['old task', 'still posting'])
    clock.now -= 10 * 60_000
  })

  it('keeps a prompt when a system notice row lands during the grace period', () => {
    let state = applySnapshot(initial(), snapshot({ messages: history }), 0, ctx)
    state = sent(state, 'a', 'my real prompt')
    clock.now += 30_000
    state = applySnapshot(state, snapshot({ seq: 11, messages: [...history,
      { id: '3', role: 'user', text: '[IMPORTANT: 2 background subagent delegations finished]', displayKind: 'internal_notification', timestamp: 300 },
    ] }), 0, ctx)
    expect(state.optimistic.map(item => item.clientId)).toEqual(['a'])
    expect(state.messages.find(message => message.id === '3')?.notice?.kind).toBe('notification')
    expect(state.messages.filter(message => message.role === 'user' && !message.notice).map(messageText)).toEqual(['old task', 'my real prompt'])
    expect(state.messages.map(message => message.id)).toEqual(['1', '2', 'a', '3'])
    clock.now -= 30_000
  })

  it('drops the prompt when a real prompt row lands during the grace period', () => {
    let state = applySnapshot(initial(), snapshot({ messages: history }), 0, ctx)
    state = sent(state, 'a', 'my real prompt')
    clock.now += 1_000
    state = applySnapshot(state, snapshot({ seq: 11, messages: [...history, { id: '3', role: 'user', text: 'another human prompt', timestamp: 300 }] }), 0, ctx)
    expect(state.optimistic).toEqual([])
    expect(userTexts(state)).toEqual(['old task', 'another human prompt'])
    clock.now -= 1_000
  })

  it('orders by transcript position even when server timestamps are far from the client clock', () => {
    let state = applySnapshot(initial(), snapshot({ messages: history }), 0, ctx)
    state = submitOptimistic(state, { clientId: 'a', text: 'next step' })
    // Rows stamped far ahead of the client clock must not reorder or drop the bubble.
    state = applySnapshot(state, snapshot({ seq: 11, running: true, messages: [...history,
      { id: '3', role: 'assistant', text: 'working on the next step', timestamp: 9_999_999_999 },
    ] }), 0, ctx)
    expect(state.messages.map(message => message.id)).toEqual(['1', '2', 'a', '3'])
    expect(state.optimistic.map(item => item.clientId)).toEqual(['a'])
  })

  it('holds a merged queue row for every submission it covers without duplicate bubbles', () => {
    let state = applySnapshot(initial(), snapshot({ messages: history }), 0, ctx)
    state = sent(state, 'a', 'first')
    state = sent(state, 'b', 'second')
    state = sent(state, 'c', 'third')
    state = applySnapshot(state, snapshot({ seq: 11, running: true, messages: [...history,
      { id: '3', role: 'user', text: 'first\n\nsecond\n\nthird', pending: 'queued', timestamp: 300 },
    ] }), 0, ctx)
    expect(state.messages.filter(message => message.role === 'user')).toHaveLength(2)
    expect(state.messages.find(message => message.id === '3')?.clientIds).toEqual(['a', 'b', 'c'])
    expect(state.optimistic.map(item => item.clientId)).toEqual(['a', 'b', 'c'])
    expect(state.clientToMessage).toEqual({ a: '3', b: '3', c: '3' })
  })

  it('expires an idle, settled submission on the client clock with no further snapshot', () => {
    let state = applySnapshot(initial(), snapshot({ messages: history }), 0, ctx)
    state = sent(state, 'a', 'ghost prompt')
    state = applySnapshot(state, snapshot({ seq: 11, messages: history }), 0, ctx)
    expect(state.optimistic[0].idleSince).toBe(clock.now)
    expect(expireSubmissions(state, clock.now + 30_000)).toBe(state)
    const expired = expireSubmissions(state, clock.now + 61_000)
    expect(expired.optimistic).toEqual([])
    expect(userTexts(expired)).toEqual(['old task'])
  })

  it('starts the grace period only after the POST settles', () => {
    let state = applySnapshot(initial(), snapshot({ messages: history }), 0, ctx)
    state = submitOptimistic(state, { clientId: 'a', text: 'slow prompt' })
    // An idle snapshot while the POST is still in flight must not start the clock.
    state = applySnapshot(state, snapshot({ seq: 11, messages: history }), 0, ctx)
    expect(state.optimistic[0].idleSince).toBeNull()
    expect(expireSubmissions(state, clock.now + 600_000).optimistic).toHaveLength(1)
    // A snapshot that landed before settlement leaves the chat idle, so settlement starts the clock.
    state = settleSubmission(state, 'a', clock.now + 1_000)
    expect(state.optimistic[0].idleSince).toBe(clock.now + 1_000)
    expect(expireSubmissions(state, clock.now + 30_000)).toBe(state)
  })

  it('restarts the grace period when a new turn starts', () => {
    let state = applySnapshot(initial(), snapshot({ messages: history }), 0, ctx)
    state = sent(state, 'a', 'ghost prompt')
    state = applySnapshot(state, snapshot({ seq: 11, messages: history }), 0, ctx)
    expect(state.optimistic[0].idleSince).toBe(clock.now)
    state = applySnapshot(state, snapshot({ seq: 12, running: true, inflight: { user: 'other', assistant: '', streaming: true }, messages: history }), 0, ctx)
    expect(state.optimistic[0].idleSince).toBeNull()
    expect(expireSubmissions(state, clock.now + 120_000).optimistic).toHaveLength(1)
  })
})

describe('review follow-ups', () => {
  it('never moves on because older paged history arrives', () => {
    let state = applySnapshot(initial(), snapshot({ messages: history }), 0, ctx)
    state = sent(state, 'a', 'pending prompt')
    // A page of older rows slides in ahead of the anchor.
    state = applySnapshot(state, snapshot({ seq: 11, olderCursor: '900', messages: [
      { id: '0', role: 'user', text: 'even older task', timestamp: 50 },
      ...history,
    ] }), 0, ctx)
    expect(state.optimistic.map(item => item.clientId)).toEqual(['a'])
    expect(userTexts(state)).toEqual(['even older task', 'old task', 'pending prompt'])
  })

  it('keeps two pending sends in submission order under one anchor', () => {
    let state = applySnapshot(initial(), snapshot({ messages: history }), 0, ctx)
    state = submitOptimistic(state, { clientId: 'a', text: 'first' })
    state = submitOptimistic(state, { clientId: 'b', text: 'second' })
    state = applySnapshot(state, snapshot({ seq: 11, running: true, messages: [...history,
      { id: '3', role: 'assistant', text: 'working', timestamp: 300 },
    ] }), 0, ctx)
    expect(state.messages.map(message => message.id)).toEqual(['1', '2', 'a', 'b', '3'])
  })

  it('keeps an accepted steer after the reply once the turn completes without its row', () => {
    let state = applySnapshot(initial(), snapshot({ running: true, inflight: { user: 'start', assistant: '', streaming: true }, messages: [
      { id: '1', role: 'user', text: 'start', pending: 'inflight', timestamp: 100 },
    ] }), 0, ctx)
    state = applyLive(state, [{ type: 'message.delta', seq: 11, payload: { text: 'done' } }], ctx)
    state = submitOptimistic(state, { clientId: 's', text: 'change course' })
    state = placeSteer(state, 's')
    expect(state.messages.map(message => message.id)).toEqual(['1', 'k:inflight:assistant', 's'])
    state = applyLive(state, [{ type: 'message.complete', seq: 12, payload: { status: 'complete', text: 'done', persisted_turn: { complete: true, final_assistant_row_id: 2, row_ids: [2], user_row_id: 1 } } }], ctx)
    expect(state.messages.some(message => message.rowId === 2)).toBe(true)
    state = applySnapshot(state, snapshot({ seq: 12, messages: [
      { id: '1', role: 'user', text: 'start', timestamp: 100 },
      { id: '2', role: 'assistant', text: 'done', timestamp: 200 },
    ] }), 0, ctx)
    expect(state.messages.map(message => message.id)).toEqual(['1', '2', 's'])
  })

  it('cancels the idle clock when the turn resumes', () => {
    let state = applySnapshot(initial(), snapshot({ messages: history }), 0, ctx)
    state = sent(state, 'a', 'ghost prompt')
    state = applySnapshot(state, snapshot({ seq: 11, messages: history }), 0, ctx)
    expect(state.optimistic[0].idleSince).toBe(clock.now)
    state = applyLive(state, [{ type: 'message.start', seq: 12 }], ctx)
    expect(state.optimistic[0].idleSince).toBeNull()
    expect(expireSubmissions(state, clock.now + 600_000).optimistic).toHaveLength(1)
  })

  it('does not expire a prompt that a queue row still covers', () => {
    let state = applySnapshot(initial(), snapshot({ messages: history }), 0, ctx)
    state = sent(state, 'a', 'held prompt')
    state = applySnapshot(state, snapshot({ seq: 11, messages: history }), 0, ctx)
    // The POST answered queued, so the same bubble now waits in the queue.
    state = { ...state, messages: state.messages.map(message => message.id === 'a' ? { ...message, source: 'queued' as const } : message) }
    expect(expireSubmissions(state, clock.now + 600_000).optimistic).toHaveLength(1)
  })
})
