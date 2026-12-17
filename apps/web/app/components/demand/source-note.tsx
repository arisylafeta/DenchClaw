import css from "./demand.module.css";
import { isResearched, lacksSource, sourceText, type DemandLine } from "@/lib/demand-screen";

type Source = Pick<DemandLine, "basis" | "source" | "evidence_url" | "evidence_quote" | "evidence_checked_on">;

/**
 * Where a line came from, quietly: demand_v's short label, the buyer's words on hover, the evidence link when there is one.
 * A line with neither a link nor words says "No link or quote" in the same muted text.
 */
export function SourceNote({ line }: { line: Source }) {
  const text = sourceText(line);
  const missing = lacksSource(line);
  if (!text && !missing && !line.evidence_url) return null;
  const href = line.evidence_url && /^https?:\/\//i.test(line.evidence_url) ? line.evidence_url : null;
  return (
    <span className={`${css.sub} ${css.source}`} title={line.evidence_quote ?? undefined}>
      {text && <span className={isResearched(line) ? css.researched : undefined}>{text}</span>}
      {href && <a href={href} target="_blank" rel="noreferrer" className={css.link}>Link</a>}
      {missing && <span title="Nothing saved that shows where this came from">No link or quote</span>}
    </span>
  );
}
