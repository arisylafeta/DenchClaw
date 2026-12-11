import { describe, expect, it } from 'vitest'
import { applyLive, applySnapshot, initialReconcileState, markSteerPending, submitOptimistic } from './reconcile'
import { messageText } from './reducer'
import type { GatewayChatSnapshot } from './snapshot'

/**
 * A long, busy chat keeps rebuilding its transcript from snapshots while prompts,
 * steers and subagent output land out of order. These cover the states where a
 * submission used to outlive its turn and get re-appended under newer output.
 */
const ctx = { now: () => 1_000_000, id: (() => { let id = 0; return () => `live-${++id}` })() }
const snapshot = (extra: Partial<GatewayChatSnapshot> = {}): GatewayChatSnapshot => ({
  key: 'k', conversation: { id: 's', profile: 'p', title: '', working: false },
  messages: [], running: false, pendingRequests: [], generation: 2, seq: 10, ...extra,
})
const initial = () => initialReconcileState('s', 'k')
const userTexts = (state: ReturnType<typeof initial>) => state.messages.filter(message => message.role === 'user').map(messageText)

describe('prompt hydration ordering', () => {
  it('keeps a prompt above the reasoning produced after it when its durable row carries the CRM sender label', () => {
    const sent = 'I did not want to go so down. My big concern is that we adopted ReBatteryMail'
    let state = submitOptimistic(initial(), { clientId: 'a', text: sent, submittedAt: 900_000 })
    // The stored row keeps the `[User: Name <email>]` label the CRM writes before a prompt.
    state = applySnapshot(state, snapshot({ seq: 11, running: true, messages: [
      { id: '1', role: 'user', text: `[User: Ari <ari@rebattery.io>]\n\n${sent}`, timestamp: 900_100 },
      { id: '2', role: 'assistant', parts: [{ type: 'reasoning', text: 'The lead is in the queue for ReBatteryMail' }], timestamp: 901_000 },
      { id: '3', role: 'assistant', text: 'Checking the mail worker', timestamp: 902_000 },
    ] }), 0, ctx)
    expect(state.messages.map(message => message.id)).toEqual(['1', '2', '3'])
    expect(state.messages.filter(message => message.role === 'user')).toHaveLength(1)
    expect(state.optimistic).toEqual([])
    // A later snapshot must not move it back down.
    state = applySnapshot(state, snapshot({ seq: 12, running: true, messages: [
      { id: '1', role: 'user', text: `[User: Ari <ari@rebattery.io>]\n\n${sent}`, timestamp: 900_100 },
      { id: '2', role: 'assistant', parts: [{ type: 'reasoning', text: 'The lead is in the queue for ReBatteryMail' }], timestamp: 901_000 },
      { id: '3', role: 'assistant', text: 'Checking the mail worker', timestamp: 902_000 },
      { id: '4', role: 'assistant', text: 'The queue is empty', timestamp: 903_000 },
    ] }), 0, ctx)
    expect(state.messages.at(-1)?.segments.map(segment => segment.type === 'text' ? segment.text : '').join('')).toBe('The queue is empty')
    expect(state.messages.at(-1)?.role).toBe('assistant')
  })

  it('drops a submission whose turn started and finished without persisting it', () => {
    let state = applySnapshot(initial(), snapshot({ messages: [{ id: '1', role: 'user', text: 'old task', timestamp: 100 }, { id: '2', role: 'assistant', text: 'old answer', timestamp: 200 }] }), 0, ctx)
    state = submitOptimistic(state, { clientId: 'a', text: 'never reached the agent', submittedAt: 500 })
    // A newer prompt took the turn and the chat is idle again: this one is not coming back.
    state = applySnapshot(state, snapshot({ seq: 11, messages: [
      { id: '1', role: 'user', text: 'old task', timestamp: 100 },
      { id: '2', role: 'assistant', text: 'old answer', timestamp: 200 },
      { id: '3', role: 'user', text: 'another prompt', timestamp: 900 },
      { id: '4', role: 'assistant', text: 'another answer', timestamp: 950 },
    ] }), 0, ctx)
    expect(state.messages.map(message => message.id)).toEqual(['1', '2', '3', '4'])
    expect(userTexts(state)).toEqual(['old task', 'another prompt'])
    expect(state.optimistic).toEqual([])
  })

  it('prunes a steer whose interrupted turn never stored it', () => {
    let state = applySnapshot(initial(), snapshot({ running: true, inflight: { user: 'start', assistant: '', streaming: true } }), 0, ctx)
    state = submitOptimistic(state, { clientId: 's', text: 'have a subagent do this man', submittedAt: 500 })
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

  it('keeps a still-pending prompt above output that arrived after it, not below the live block', () => {
    let state = applySnapshot(initial(), snapshot({ running: true, inflight: { user: 'start', assistant: '', streaming: true }, messages: [
      { id: '1', role: 'user', text: 'start', pending: 'inflight', timestamp: 100 },
    ] }), 0, ctx)
    state = submitOptimistic(state, { clientId: 'a', text: 'new instruction', submittedAt: 400 })
    state = applyLive(state, [{ type: 'reasoning.delta', seq: 11, payload: { text: 'Thinking about the new instruction' } }], ctx)
    // The turn's own rows are already durable but this prompt's row is not in the page yet.
    state = applySnapshot(state, snapshot({ seq: 12, running: true, inflight: { user: 'start', assistant: '', streaming: true }, messages: [
      { id: '1', role: 'user', text: 'start', pending: 'inflight', timestamp: 100 },
      { id: '2', role: 'assistant', parts: [{ type: 'reasoning', text: 'Thinking about the new instruction' }], timestamp: 600 },
    ] }), 0, ctx)
    expect(state.messages.map(message => message.id)).toEqual(['1', 'a', '2', 'k:inflight:assistant'])
    expect(state.optimistic.map(item => item.clientId)).toEqual(['a'])
  })

  it('removes a resolved submission from the optimistic list so it cannot be replayed later', () => {
    let state = submitOptimistic(initial(), { clientId: 'a', text: 'hello', submittedAt: 100 })
    state = applySnapshot(state, snapshot({ messages: [{ id: '1', role: 'user', text: 'hello', timestamp: 200 }] }), 0, ctx)
    expect(state.optimistic).toEqual([])
    expect(state.messages.map(message => message.id)).toEqual(['1'])
  })
})
