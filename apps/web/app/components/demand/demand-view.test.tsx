// @vitest-environment jsdom
import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { DemandLine } from "@/lib/demand-screen";
import type { Want } from "@/lib/crm-postgres/demand-tracker";
import { DemandView, agoLabel, daysSince, waitingLabel } from "./demand-view";

const today = new Date("2026-12-06T15:00:00Z");
const want = (patch: Partial<Want>) => ({ waiting_on: "us", waiting_since: "2026-11-26", asked_on: "2026-11-26", ...patch }) as Want;

describe("demand page labels", () => {
  it("counts whole days", () => {
    expect(daysSince("2026-11-26", today)).toBe(10);
    expect(daysSince("2026-12-06", today)).toBe(0);
    expect(daysSince(null, today)).toBeNull();
  });

  it("counts days by London's calendar day, not UTC's", () => {
    // 23:30 UTC on 5 Jun is 00:30 on 6 Jun in London (BST): the 5th is one day ago, not today.
    expect(daysSince("2026-06-05", new Date("2026-06-05T23:30:00Z"))).toBe(1);
    // In winter (GMT) London and UTC agree.
    expect(daysSince("2026-12-05", new Date("2026-12-05T23:30:00Z"))).toBe(0);
    expect(daysSince("2026-12-31", new Date("2027-01-01T00:30:00Z"))).toBe(1);
  });

  it("shows a wait on us in days, late from one day, and an answered want as on them", () => {
    expect(waitingLabel(want({}), today)).toEqual({ text: "10 d", late: true });
    expect(waitingLabel(want({ waiting_since: "2026-12-06" }), today)).toEqual({ text: "today", late: false });
    expect(waitingLabel(want({ waiting_on: "them" }), today)).toEqual({ text: "on them", late: false });
  });

  it("says when the matches were last checked", () => {
    const now = Date.parse("2026-12-06T15:00:00Z");
    expect(agoLabel(null, now)).toBe("Not checked yet");
    expect(agoLabel("2026-12-06T14:59:30Z", now)).toBe("Checked just now");
    expect(agoLabel("2026-12-06T14:20:00Z", now)).toBe("Last checked 40 minutes ago");
    expect(agoLabel("2026-12-06T09:00:00Z", now)).toBe("Last checked 6 hours ago");
    expect(agoLabel("2026-12-02T15:00:00Z", now)).toBe("Last checked 4 days ago");
  });
});

const line = (patch: Partial<DemandLine>): DemandLine => ({
  id: "l1", ref: "W-0001", request_id: "r1", request_ref: "W-0001", line_no: 1, buyer: "Buyer One", company_id: null, persona: null, owner: "Alex",
  email: null, location: null, wants: "Leaf 40 kWh packs", total_quantity: null, batch_rule: null, price_rule: null,
  quantity: null, qty_unit: null, qty_total: null, remaining_qty: null, filled_qty: null, size: "small", standing: false, repeat: false,
  ceiling: null, volume: null, asked_on: "2026-12-01", last_confirmed_on: null, reconfirm_due: false, last_offered_on: null, deals_paid: 0, status: "open",
  status_reason: null, filled_short: false, closed_on: null, stage: "New", waiting_on: "them", waiting_since: null,
  matches: { live: 0, best: null, covers: null, needed: null }, checked_at: null, basis: "stated", channel: null, channel_detail: null,
  evidence_url: null, evidence_quote: null, evidence_checked_on: null, source: null, search: "", ...patch,
});

function serve(views: Partial<Record<"open" | "repeat" | "history", DemandLine[]>>, me: string | null = "Sean") {
  const fetchMock = vi.fn(async (url: string) => {
    const view = /view=(\w+)/.exec(url)?.[1] as "all" | "open" | "repeat" | "history" | undefined;
    if (view === "all") return new Response(JSON.stringify({ open: views.open ?? [], repeat: views.repeat ?? [], history: views.history ?? [], me }), { status: 200 });
    if (view) return new Response(JSON.stringify({ lines: views[view] ?? [], me }), { status: 200 });
    return new Response(JSON.stringify({ matches: [], checked_at: null, found: 0, added: 0, gone: 0 }), { status: 200 });
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

describe("Demand page views", () => {
  afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

  it("groups lines under their request and lists waiting-on-us first", async () => {
    serve({ open: [
      line({ id: "a", ref: "W-aaaa", request_id: "ra", request_ref: "W-aaaa", buyer: "Quiet Buyer", owner: "Sean", waiting_on: "them" }),
      line({ id: "b1", ref: "W-b001", request_id: "rb", request_ref: "W-bbbb", buyer: "Many Lines Ltd", owner: "Sean", line_no: 1, waiting_on: "us", waiting_since: "2026-11-01", total_quantity: "100 to 200 packs", batch_rule: "batches of 12" }),
      line({ id: "b2", ref: "W-b002", request_id: "rb", request_ref: "W-bbbb", buyer: "Many Lines Ltd", owner: "Sean", line_no: 2, waiting_on: "us", waiting_since: "2026-11-01" }),
    ] });
    render(<DemandView />);
    await screen.findByText("Many Lines Ltd");
    expect(screen.getByText("100 to 200 packs · batches of 12")).toBeTruthy();
    expect(screen.getByText("2 lines")).toBeTruthy();
    expect(screen.getByText("Line 1")).toBeTruthy();
    const rows = screen.getAllByRole("row").map((r) => r.textContent ?? "");
    expect(rows.findIndex((r) => r.includes("Many Lines Ltd"))).toBeLessThan(rows.findIndex((r) => r.includes("Quiet Buyer")));
  });

  it("defaults the owner to the signed-in person and shows size as a badge", async () => {
    serve({ open: [
      line({ id: "a", buyer: "Sean's Buyer", owner: "Sean", size: "bulk" }),
      line({ id: "b", request_id: "r2", buyer: "Alex's Buyer", owner: "Alex" }),
    ] }, "Sean");
    render(<DemandView />);
    await screen.findByText("Sean's Buyer");
    expect(screen.queryByText("Alex's Buyer")).toBeNull();
    expect((screen.getByLabelText("Owner") as HTMLSelectElement).value).toBe("Sean");
    expect(within(screen.getAllByRole("row")[1]).getByText("Bulk")).toBeTruthy();
    await userEvent.selectOptions(screen.getByLabelText("Owner"), "all");
    expect(await screen.findByText("Alex's Buyer")).toBeTruthy();
    await userEvent.selectOptions(screen.getByLabelText("Size"), "bulk");
    expect(screen.queryByText("Alex's Buyer")).toBeNull();
  });

  it("shows every owner when the signed-in person is not Alex, Ari or Sean", async () => {
    serve({ open: [line({ id: "a", buyer: "A", owner: "Alex" }), line({ id: "b", request_id: "r2", buyer: "B", owner: "Sean" })] }, null);
    render(<DemandView />);
    await screen.findByText("A");
    expect(screen.getByText("B")).toBeTruthy();
  });

  it("shows a part-filled line's remaining quantity", async () => {
    serve({ open: [line({ id: "a", quantity: "150 packs", qty_unit: "packs", qty_total: 150, filled_qty: 50, remaining_qty: 100, owner: "Sean" })] });
    render(<DemandView />);
    expect(await screen.findByText(/100 of 150 packs left/)).toBeTruthy();
  });

  it("Repeat view: amber when demand_v says re-confirm is due, Repeat not confirmed when no one confirmed it", async () => {
    serve({ open: [], repeat: [
      line({ id: "r", buyer: "Colvert", standing: true, repeat: true, last_confirmed_on: "2020-01-01", reconfirm_due: true, volume: "15 packs / month", ceiling: "€25 / kWh" }),
      line({ id: "q", request_id: "r2", buyer: "Unreviewed", standing: true, repeat: false, last_confirmed_on: null }),
    ] }, null);
    render(<DemandView />);
    await userEvent.click(await screen.findByRole("button", { name: /Repeat/ }));
    expect(await screen.findByText("Colvert")).toBeTruthy();
    expect(screen.getByText("1 Jan 2020").className).toMatch(/amber/);
    expect(screen.getAllByText("Repeat not confirmed")).toHaveLength(1);
    expect(screen.queryByText("To review")).toBeNull();
    expect(screen.getByText("€25 / kWh")).toBeTruthy();
  });

  it("History view: outcome and reason, search by product, empty state", async () => {
    serve({ open: [], history: [
      line({ id: "h1", buyer: "Asked Leaf", wants: "Nissan Leaf 40kWh", status: "not_filled", status_reason: "price_gap", closed_on: "2026-10-01" }),
      line({ id: "h2", request_id: "r2", buyer: "Asked Zoe", wants: "Zoe 52 kWh", status: "filled", closed_on: "2026-11-01" }),
    ] }, null);
    render(<DemandView />);
    await userEvent.click(await screen.findByRole("button", { name: /History/ }));
    expect(await screen.findByText("Price gap")).toBeTruthy();
    expect(screen.getByText("Filled")).toBeTruthy();
    await userEvent.type(screen.getByPlaceholderText("Product, buyer or code"), "leaf 40 kwh");
    expect(screen.queryByText("Asked Zoe")).toBeNull();
    expect(screen.getByText("Asked Leaf")).toBeTruthy();
    await userEvent.clear(screen.getByPlaceholderText("Product, buyer or code"));
    await userEvent.type(screen.getByPlaceholderText("Product, buyer or code"), "tesla");
    expect(screen.getByText("Nothing matches that.")).toBeTruthy();
  });

  it("has an empty state for each view", async () => {
    serve({});
    render(<DemandView />);
    expect(await screen.findByText("No open requests here.")).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: /Repeat/ }));
    expect(screen.getByText(/No standing demand yet/)).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: /History/ }));
    expect(screen.getByText("Nothing filled or closed yet.")).toBeTruthy();
  });

  it("says No link or quote only for a line with neither link nor words, in muted text, and Researched with the date checked", async () => {
    serve({ open: [], history: [
      line({ id: "s", buyer: "Nothing", status: "not_filled", status_reason: "lapsed", source: "Stated, source not recorded" }),
      line({ id: "q", request_id: "r3", buyer: "Has words", status: "not_filled", status_reason: "lapsed", evidence_quote: "We need Leaf packs", source: "Email: a@b.test" }),
      line({ id: "r", request_id: "r2", buyer: "Desk", basis: "researched", source: "Researched: example.com", evidence_checked_on: "2020-12-10", evidence_url: "https://example.com/x", status: "not_filled", status_reason: "lapsed" }),
    ] }, null);
    render(<DemandView />);
    await userEvent.click(await screen.findByRole("button", { name: /History/ }));
    const none = await screen.findByText("No link or quote");
    expect(screen.getAllByText("No link or quote")).toHaveLength(1);
    expect(none.className).not.toMatch(/noSource/);
    expect(screen.getByText("Email: a@b.test")).toBeTruthy();
    expect(screen.getByText("Researched: example.com · checked 10 Dec 2020")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Link" }).getAttribute("href")).toBe("https://example.com/x");
  });

  it("has no page subtitle", async () => {
    serve({ open: [line({ id: "a", owner: "Sean" })] });
    render(<DemandView />);
    await screen.findByText("Buyer One");
    expect(screen.queryByText(/Replies are drafted in Relay/)).toBeNull();
  });

  it("tab counts and cards follow the owner, persona, size and search filters", async () => {
    serve({
      open: [
        line({ id: "a", buyer: "Sean A", owner: "Sean", persona: "trader" }),
        line({ id: "b", request_id: "r2", buyer: "Sean B", owner: "Sean", persona: "trader", size: "bulk" }),
        line({ id: "c", request_id: "r3", buyer: "Alex C", owner: "Alex", persona: "trader" }),
      ],
      repeat: [line({ id: "d", request_id: "r4", buyer: "Rep S", owner: "Sean", standing: true, repeat: true }), line({ id: "e", request_id: "r5", buyer: "Rep A", owner: "Alex", standing: true, repeat: true })],
      history: [line({ id: "f", request_id: "r6", buyer: "Old A", owner: "Alex", status: "filled" })],
    }, "Sean");
    render(<DemandView />);
    await screen.findByText("Sean A");
    const tab = (name: RegExp) => screen.getByRole("button", { name }).textContent;
    expect(tab(/^Open/)).toBe("Open 2");
    expect(tab(/^Repeat/)).toBe("Repeat 1");
    // History starts on everyone, so Alex's closed line counts even though the owner filter is Sean on the other tabs.
    expect(tab(/^History/)).toBe("History 1");
    expect(screen.getByText("open lines").previousSibling?.textContent).toBe("2");
    await userEvent.selectOptions(screen.getByLabelText("Size"), "bulk");
    expect(tab(/^Open/)).toBe("Open 1");
    expect(screen.getByText("open lines").previousSibling?.textContent).toBe("1");
    await userEvent.selectOptions(screen.getByLabelText("Size"), "all");
    await userEvent.selectOptions(screen.getByLabelText("Owner"), "all");
    expect(tab(/^History/)).toBe("History 1");
    await userEvent.type(screen.getByPlaceholderText("Code, buyer or battery"), "Rep");
    expect(tab(/^Open/)).toBe("Open 0");
    expect(tab(/^Repeat/)).toBe("Repeat 2");
  });

  it("History starts on all owners so ownerless closed lines show; a picked owner then applies to every tab", async () => {
    serve({
      open: [line({ id: "a", buyer: "Sean A", owner: "Sean" })],
      history: [line({ id: "h1", request_id: "r2", buyer: "Nobody Owns", owner: null, status: "filled" }),
        line({ id: "h2", request_id: "r3", buyer: "Alex Closed", owner: "Alex", status: "not_filled" })],
    }, "Sean");
    render(<DemandView />);
    await screen.findByText("Sean A");
    expect((screen.getByLabelText("Owner") as HTMLSelectElement).value).toBe("Sean");
    await userEvent.click(screen.getByRole("button", { name: /History/ }));
    expect((screen.getByLabelText("Owner") as HTMLSelectElement).value).toBe("all");
    expect(screen.getByText("Nobody Owns")).toBeTruthy();
    expect(screen.getByText("Alex Closed")).toBeTruthy();
    await userEvent.selectOptions(screen.getByLabelText("Owner"), "Alex");
    expect(screen.queryByText("Nobody Owns")).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: /Open/ }));
    expect(screen.queryByText("Sean A")).toBeNull();
  });

  it("loads all three views in one request, and re-reads only the checked line's view afterwards", async () => {
    const fetchMock = serve({ open: [line({ id: "a", owner: "Sean" })], repeat: [line({ id: "r", request_id: "r9", owner: "Sean", standing: true, repeat: true })] });
    render(<DemandView />);
    await userEvent.click(await screen.findByText("Buyer One"));
    await waitFor(() => expect(screen.getByRole("button", { name: /^Open/ })).toBeTruthy());
    const demandCalls = () => (fetchMock.mock.calls as unknown[][]).map(([u]) => String(u)).filter((u) => u.startsWith("/api/demand?"));
    await waitFor(() => expect(demandCalls()).toEqual(["/api/demand?view=all", "/api/demand?view=open"]));
  });

  it("keeps an email-address buyer on one line with the full value in the title", async () => {
    serve({ open: [line({ id: "a", buyer: "eyadabuhbleh@yahoo.com", owner: "Sean" })] });
    render(<DemandView />);
    const name = await screen.findByText("eyadabuhbleh@yahoo.com");
    expect(name.className).toMatch(/oneLine/);
    expect(name.getAttribute("title")).toBe("eyadabuhbleh@yahoo.com");
  });

  it("shows the request's quantity once: lines under a header show only a different quantity", async () => {
    serve({ open: [
      line({ id: "a", request_id: "r1", line_no: 1, owner: "Sean", total_quantity: "100 to 200 packs", quantity: "100 to 200 packs" }),
      line({ id: "b", request_id: "r1", line_no: 2, owner: "Sean", total_quantity: "100 to 200 packs", quantity: "40 packs", wants: "Second pack" }),
    ] });
    render(<DemandView />);
    await screen.findByText("Second pack");
    expect(screen.getAllByText("100 to 200 packs")).toHaveLength(1);
    expect(screen.getByText("Qty 40 packs")).toBeTruthy();
  });

  it("opens a closed line's saved matches without running a fresh check", async () => {
    const fetchMock = serve({ open: [], history: [line({ id: "h1", buyer: "Closed Buyer", status: "filled" })] }, null);
    render(<DemandView />);
    await userEvent.click(await screen.findByRole("button", { name: /History/ }));
    await userEvent.click(await screen.findByText("Closed Buyer"));
    await screen.findByText("No saved matches.");
    await waitFor(() => expect(fetchMock.mock.calls.some(([u]) => String(u).includes("/matches"))).toBe(true));
    expect((fetchMock.mock.calls as unknown[][]).some(([, init]) => (init as RequestInit | undefined)?.method === "POST")).toBe(false);
  });
});
