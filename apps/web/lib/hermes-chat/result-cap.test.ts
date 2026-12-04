import { describe, expect, it } from 'vitest'
import { capResult, RESULT_CAP } from './result-cap'

describe('capResult', () => {
  it('keeps small results untouched, by identity', () => {
    const small = { ok: true, rows: [1, 2, 3] }
    expect(capResult(small)).toBe(small)
    expect(capResult('short')).toBe('short')
    expect(capResult(undefined)).toBeUndefined()
  })
  it('clips huge strings and says how much was dropped', () => {
    const out = capResult('x'.repeat(RESULT_CAP + 500)) as string
    expect(out.length).toBeLessThan(RESULT_CAP + 100)
    expect(out).toContain('500 more characters')
  })
  it('turns an enormous object into a clipped JSON string', () => {
    const out = capResult({ rows: Array.from({ length: 50_000 }, (_, i) => ({ i })) })
    expect(typeof out).toBe('string')
    expect((out as string).length).toBeLessThan(RESULT_CAP + 100)
  })
})
