import css from "./demand.module.css";
import { isResearched, lacksSource, sourceText, type DemandLine } from "@/lib/demand-screen";

type Source = Pick<DemandLine, "basis" | "source_label" | "channel" | "evidence_url" | "evidence_quote" | "evidence_checked_on">;

/**
 * Where a line came from, quietly: one short label, the buyer's words on hover, the evidence link when there is one.
 * Researched lines say so in words and show the date checked; a stated line with no source gets a small marker.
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
      {missing && <span className={css.noSource} title="A stated line needs a link or the buyer's words">no source</span>}
    </span>
  );
}
