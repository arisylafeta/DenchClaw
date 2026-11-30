/**
 * Models sometimes print a space-aligned table as plain text. Markdown collapses
 * it into one run-on paragraph, so wrap runs of column-aligned lines in a code
 * fence (monospace keeps the columns). Existing fences and pipe tables are left alone.
 */
const ALIGNED = /^\S.*\S {2,}\S/;
const isAligned = (line: string) => ALIGNED.test(line) && !/^\s*([-*+>#|]|\d+[.)])\s/.test(line) && !line.includes("|");
const isTitle = (line: string) => line.trim().length > 0 && line.trim().length <= 60 && !/ {2,}/.test(line) && !/^\s*([-*+>#|`]|\d+[.)])/.test(line);

export function fenceAlignedText(text: string): string {
  if (!/\S {2,}\S/.test(text)) { return text; }
  const lines = text.split("\n");
  const out: string[] = [];
  let fenced = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^\s*(```|~~~)/.test(line)) { fenced = !fenced; out.push(line); continue; }
    if (fenced || !isAligned(line)) { out.push(line); continue; }
    let end = i;
    while (end + 1 < lines.length && isAligned(lines[end + 1])) { end++; }
    if (end - i + 1 < 3) { out.push(...lines.slice(i, end + 1)); i = end; continue; }
    const prev = out[out.length - 1];
    const title = prev !== undefined && isTitle(prev) && (out.length < 2 || out[out.length - 2].trim() === "") ? out.pop() : undefined;
    if (out.length && out[out.length - 1].trim() !== "") { out.push(""); }
    out.push("```", ...(title !== undefined ? [title] : []), ...lines.slice(i, end + 1), "```");
    i = end;
  }
  return out.join("\n");
}
