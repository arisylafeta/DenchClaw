"use client";

import { useEffect, useMemo, useState } from "react";
import {
  PERSONA_LABEL, REPEAT_UNCONFIRMED, SIZE_LABEL, confirmedState, formatDay, headerParts, outcomeLabel, quantityLabel, reasonLabel, splitForCompany,
  type CompanyStrip, type DemandLine, type RequestGroup,
} from "@/lib/demand-screen";
import { SourceNote } from "../demand/source-note";

const cardStyle = { borderColor: "var(--color-border)", background: "var(--color-surface)" };
const muted = { color: "var(--color-text-muted)" };
const chip = { background: "var(--color-surface-hover)", color: "var(--color-text-muted)" };

export type CompanyDemandData = { strip: CompanyStrip; lines: DemandLine[] };
export type CompanyDemandState = { data: CompanyDemandData | null; error: string | null; loading: boolean };

/** One fetch for the strip and the panel; read only. */
export function useCompanyDemand(companyId: string): CompanyDemandState {
  const [state, setState] = useState<CompanyDemandState>({ data: null, error: null, loading: true });
  useEffect(() => {
    let live = true;
    setState({ data: null, error: null, loading: true });
    fetch(`/api/crm/companies/${encodeURIComponent(companyId)}/demand`, { cache: "no-store" })
      .then(async (res) => {
        const body = await res.json().catch(() => ({})) as Partial<CompanyDemandData> & { error?: string };
        if (!res.ok || !body.strip || !body.lines) throw new Error(body.error ?? `HTTP ${res.status}`);
        if (live) setState({ data: body as CompanyDemandData, error: null, loading: false });
      })
      .catch((err) => { if (live) setState({ data: null, error: err instanceof Error ? err.message : "Could not load demand.", loading: false }); });
    return () => { live = false; };
  }, [companyId]);
  return state;
}

/** Persona, what they buy, open requests, repeat lines, deals, last contact: every figure computed in company_summary_v. */
export function CompanyDemandStrip({ state }: { state: CompanyDemandState }) {
  if (!state.data) return null;
  const { strip } = state.data;
  const facts: [string, string][] = [
    ["Persona", strip.persona ? PERSONA_LABEL[strip.persona] ?? strip.persona : "Not set"],
    ["Buys", strip.buys.length ? strip.buys.join(", ") : "Not known"],
    ["Open requests", String(strip.open_requests)],
    ["Repeat lines", String(strip.repeat_lines)],
    ["Deals", String(strip.deals_paid)],
    ["Last contact", strip.last_contact_on ? formatDay(strip.last_contact_on) : "Never"],
  ];
  return (
    <dl aria-label="Buyer summary" className="grid grid-cols-2 gap-x-6 gap-y-2 rounded-2xl border p-4 text-[13px] sm:grid-cols-3 lg:grid-cols-6" style={cardStyle}>
      {facts.map(([label, value]) => (
        <div key={label}>
          <dt className="text-[12px]" style={muted}>{label}</dt>
          <dd style={{ color: "var(--color-text)" }}>{value}</dd>
        </div>
      ))}
    </dl>
  );
}

function Line({ line, extra, header }: { line: DemandLine; extra?: React.ReactNode; header?: (string | null)[] }) {
  return (
    <li className="flex flex-wrap items-start justify-between gap-x-4 gap-y-1 border-t py-2 text-[13px] first:border-t-0" style={{ borderColor: "var(--color-border)" }}>
      <div className="min-w-0 flex-1">
        <div style={{ color: "var(--color-text)" }}>{line.wants}</div>
        <div className="text-[12px]" style={muted}>
          {[quantityLabel(line, header), line.ceiling ? `ceiling ${line.ceiling}` : null, line.asked_on ? `asked ${formatDay(line.asked_on)}` : null]
            .filter(Boolean).join(" · ")}
        </div>
        <SourceNote line={line} />
      </div>
      <div className="flex shrink-0 items-center gap-2 text-[12px]" style={muted}>
        {extra}
      </div>
    </li>
  );
}

function Group({ group }: { group: RequestGroup }) {
  const rule = headerParts(group).filter(Boolean).join(" · ");
  return (
    <div className="border-t pt-3 first:border-t-0 first:pt-0" style={{ borderColor: "var(--color-border)" }}>
      <div className="flex flex-wrap items-baseline gap-x-3 text-[13px]">
        <span className="font-mono text-[12px]" style={muted}>{group.ref ?? "–"}</span>
        {rule && <span style={{ color: "var(--color-text)" }}>{rule}</span>}
        {group.owner && <span className="text-[12px]" style={muted}>{group.owner}</span>}
      </div>
      <ul>
        {group.lines.map((line) => (
          <Line key={line.id} line={line} header={headerParts(group)} extra={
            <>
              <span className="rounded-full px-2 py-0.5" style={chip}>{SIZE_LABEL[line.size]}</span>
              <span className="rounded-full px-2 py-0.5" style={chip}>{line.stage}</span>
            </>
          } />
        ))}
      </ul>
    </div>
  );
}

/** Each request with its lines: open first, then repeat, then a collapsed count of closed ones. */
export function CompanyDemandPanel({ state }: { state: CompanyDemandState }) {
  const { open, repeat, history, closed } = useMemo(() => {
    const lines = state.data?.lines ?? [];
    return { ...splitForCompany(lines), closed: lines.filter((l) => l.status !== "open") };
  }, [state.data]);
  const empty = !open.length && !repeat.length && !history;
  return (
    <section aria-label="Demand" className="rounded-2xl border p-4" style={cardStyle}>
      <h3 className="mb-3 text-[14px] font-semibold" style={{ color: "var(--color-text)" }}>Demand</h3>
      {state.loading && <p className="text-[13px]" style={muted}>Loading demand…</p>}
      {state.error && <p role="alert" className="text-[13px]" style={{ color: "var(--color-error, #b42318)" }}>{state.error}</p>}
      {state.data && empty && <p className="text-[13px]" style={muted}>No demand yet. Requests appear here when this buyer asks for something.</p>}
      {state.data && !empty && (
        <div className="space-y-4">
          {open.length > 0 && (
            <div className="space-y-3">
              <h4 className="text-[12px] font-medium" style={muted}>Open</h4>
              {open.map((group) => <Group key={group.key} group={group} />)}
            </div>
          )}
          {repeat.length > 0 && (
            <div>
              <h4 className="text-[12px] font-medium" style={muted}>Repeat</h4>
              <ul>
                {repeat.map((line) => {
                  const confirmed = confirmedState(line);
                  return (
                    <Line key={line.id} line={line} extra={
                      <>
                        {line.volume && <span>{line.volume}</span>}
                        <span style={confirmed.stale ? { color: "var(--color-warning, #8a5300)" } : undefined}>
                          {confirmed.text === "Never" ? "Never confirmed" : `Confirmed ${confirmed.text}`}
                        </span>
                        {confirmed.review && <span title="Asked for regularly, but no one has confirmed it as Repeat yet">{REPEAT_UNCONFIRMED}</span>}
                      </>
                    } />
                  );
                })}
              </ul>
            </div>
          )}
          {history > 0 && (
            <details>
              <summary className="cursor-pointer text-[12px] font-medium" style={muted}>History · {history}</summary>
              <ul>
                {closed.map((line) => (
                  <Line key={line.id} line={line} extra={
                    <span>{[outcomeLabel(line), reasonLabel(line.status_reason)].filter(Boolean).join(" · ")}</span>
                  } />
                ))}
              </ul>
            </details>
          )}
        </div>
      )}
    </section>
  );
}
