// @vitest-environment jsdom
import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import type { DemandLine } from "@/lib/demand-screen";
import { CompanyDemandPanel, CompanyDemandStrip, useCompanyDemand } from "./company-demand-panel";

const line = (patch: Partial<DemandLine>): DemandLine => ({
  id: "l1", ref: "W-0001", request_id: "r1", request_ref: "W-0001", line_no: 1, buyer: "Buyer", company_id: "co_1", persona: null, owner: "Alex",
  email: null, location: null, wants: "Leaf 40 kWh packs", total_quantity: null, batch_rule: null, price_rule: null,
  quantity: null, qty_unit: null, qty_total: null, remaining_qty: null, filled_qty: null, size: "small", standing: false, repeat: false,
  ceiling: null, volume: null, asked_on: "2026-12-01", last_confirmed_on: null, reconfirm_due: false, last_offered_on: null, deals_paid: 0, status: "open",
  status_reason: null, filled_short: false, closed_on: null, stage: "New", waiting_on: null, waiting_since: null,
  matches: { live: 0, best: null, covers: null, needed: null }, checked_at: null, basis: "stated", channel: null, channel_detail: null,
  evidence_url: null, evidence_quote: null, evidence_checked_on: null, source: null, search: "", ...patch,
});

const strip = { persona: "trader", buys: ["packs", "modules"], open_requests: 2, repeat_lines: 1, deals_paid: 3, last_contact_on: "2026-12-10" };

function Page({ lines }: { lines: DemandLine[] }) {
  const state = useCompanyDemand("co_1");
  return <><CompanyDemandStrip state={state} /><CompanyDemandPanel state={state} /></>;
}

function serve(lines: DemandLine[], status = 200) {
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify(status === 200 ? { strip, lines } : { error: "Boom" }), { status })));
}

describe("company demand panel", () => {
  afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

  it("shows the computed strip", async () => {
    serve([]);
    render(<Page lines={[]} />);
    const facts = await screen.findByLabelText("Buyer summary");
    expect(facts).toHaveTextContent("Trader");
    expect(facts).toHaveTextContent("packs, modules");
    expect(facts).toHaveTextContent("Open requests2");
    expect(facts).toHaveTextContent("Deals3");
  });

  it("lists open requests with their lines, then repeat, then a collapsed history count", async () => {
    serve([
      line({ id: "a", request_id: "r1", request_ref: "W-r1", wants: "Open A", total_quantity: "10 packs" }),
      line({ id: "b", request_id: "r1", request_ref: "W-r1", line_no: 2, wants: "Open B" }),
      line({ id: "c", request_id: "r2", standing: true, repeat: true, wants: "Standing C", last_confirmed_on: "2020-01-01" }),
      line({ id: "d", request_id: "r3", status: "not_filled", status_reason: "price_gap", wants: "Closed D" }),
    ]);
    render(<Page lines={[]} />);
    await screen.findByText("Open A");
    expect(screen.getByText("W-r1")).toBeTruthy();
    expect(screen.getByText("Open B")).toBeTruthy();
    expect(screen.getByText("Standing C")).toBeTruthy();
    const history = screen.getByText("History · 1").closest("details") as HTMLDetailsElement;
    expect(history.open).toBe(false);
    expect(history).toHaveTextContent("Price gap");
  });

  it("says so when there is no demand, and shows an error", async () => {
    serve([]);
    const { unmount } = render(<Page lines={[]} />);
    expect(await screen.findByText(/No demand yet/)).toBeTruthy();
    unmount();
    serve([], 500);
    render(<Page lines={[]} />);
    expect(await screen.findByRole("alert")).toHaveTextContent("Boom");
  });

  it("shows the request's quantity once and a line's own only when it differs", async () => {
    serve([
      line({ id: "a", request_id: "r1", request_ref: "W-r1", wants: "Open A", total_quantity: "100 to 200 packs", quantity: "100 to 200 packs" }),
      line({ id: "b", request_id: "r1", request_ref: "W-r1", line_no: 2, wants: "Open B", total_quantity: "100 to 200 packs", quantity: "40 packs" }),
    ]);
    render(<Page lines={[]} />);
    await screen.findByText("Open A");
    expect(screen.getAllByText(/100 to 200 packs/)).toHaveLength(1);
    expect(screen.queryByText(/Qty 100 to 200 packs/)).toBeNull();
    expect(screen.getByText(/Qty 40 packs/)).toBeTruthy();
  });

  it("repeat lines: Repeat not confirmed, amber when stale, dates in one format", async () => {
    serve([
      line({ id: "c", request_id: "r2", standing: true, repeat: false, wants: "Standing C", last_confirmed_on: "2020-01-05", reconfirm_due: true, asked_on: "2019-03-02" }),
    ]);
    render(<Page lines={[]} />);
    await screen.findByText("Standing C");
    expect(screen.getByText("Repeat not confirmed")).toBeTruthy();
    expect(screen.queryByText("To review")).toBeNull();
    expect(screen.getByText("Confirmed 5 Jan 2020").style.color).toMatch(/warning/);
    expect(screen.getByText(/asked 2 Mar 2019/)).toBeTruthy();
  });

  it("labels researched lines, and says No link or quote only when there is no link and no words", async () => {
    serve([
      line({ id: "a", wants: "Researched line", basis: "researched", source: "Researched: example.com", evidence_checked_on: "2020-12-10", evidence_url: "https://example.com" }),
      line({ id: "b", request_id: "r2", wants: "Stated line", basis: "stated" }),
      line({ id: "c", request_id: "r3", wants: "Has words", evidence_quote: "We want packs", source: "Email: a@b.test" }),
    ]);
    render(<Page lines={[]} />);
    expect(await screen.findByText("Researched: example.com · checked 10 Dec 2020")).toBeTruthy();
    expect(screen.getAllByText("No link or quote")).toHaveLength(1);
  });
});
