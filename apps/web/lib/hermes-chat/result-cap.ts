/**
 * Tool results can be enormous (a fetched web page, a whole file, a query dump). The browser only ever
 * shows a short preview plus a capped copy button, so it keeps at most this much of any one result.
 * The server still holds the full result; only the tab's memory (and the cost of re-parsing it on
 * every render and reconcile) is bounded.
 */
export const RESULT_CAP = 100_000

export function capResult(result: unknown): unknown {
  if (typeof result === 'string') return clip(result)
  if (result && typeof result === 'object') {
    let text: string | undefined
    try { text = JSON.stringify(result) } catch { return result }
    if (text !== undefined && text.length > RESULT_CAP) return clip(text)
  }
  return result
}

function clip(text: string): string {
  return text.length > RESULT_CAP ? `${text.slice(0, RESULT_CAP)}\n…[${text.length - RESULT_CAP} more characters not kept in the browser]` : text
}
