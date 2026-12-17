import { describe, expect, it } from "vitest";
import {
  confirmedState, filterOpen, groupByRequest, lacksSource, matchesQuery, outcomeLabel, ownerFromEmail, quantityLabel, reasonLabel,
  sortGroups, sourceText, splitForCompany, type DemandLine,
} from "./demand-screen";

const line = (patch: Partial<DemandLine>): DemandLine => ({
  id: "l1", ref: "W-0001", request_id: "r1", request_ref: "W-0001", line_no: 1, buyer: "Buyer", company_id: null, persona: null, owner: "Alex",
  email: null, source: null, location: null, wants: "Leaf 40 kWh packs", total_quantity: null, batch_rule: null, price_rule: null,
  quantity: null, qty_unit: null, qty_total: null, remaining_qty: null, filled_qty: null, size: "small", standing: false, repeat: false,
  ceiling: null, volume: null, asked_on: "2026-12-01", last_confirmed_on: null, last_offered_on: null, deals_paid: 0, status: "open",
  status_reason: null, filled_short: false, closed_on: null, stage: "New", waiting_on: null, waiting_since: null,
  matches: { live: 0, best: null, covers: null, needed: null }, checked_at: null, basis: null, channel: null, channel_detail: null,
  evidence_url: null, evidence_quote: null, evidence_checked_on: null, source_label: null, search: "", ...patch,
});

describe("grouping and order", () => {
  it("puts lines under their request in line order", () => {
    const groups = groupByRequest([
      line({ id: "b", request_id: "r2", line_no: 2 }), line({ id: "a", request_id: "r2", line_no: 1 }), line({ id: "c", request_id: "r3" }),
    ]);
    expect(groups.map((g) => [g.key, g.lines.map((l) => l.id)])).toEqual([["r2", ["a", "b"]], ["r3", ["c"]]]);
  });

  it("lists waiting-on-us first, longest wait first, then the rest newest asked first", () => {
    const groups = groupByRequest([
      line({ id: "old-them", request_id: "a", asked_on: "2026-10-01", waiting_on: "them" }),
      line({ id: "new-them", request_id: "b", asked_on: "2026-12-10", waiting_on: "them" }),
      line({ id: "us-late", request_id: "c", waiting_on: "us", waiting_since: "2026-11-01" }),
      line({ id: "us-recent", request_id: "d", waiting_on: "us", waiting_since: "2026-12-05" }),
    ]);
    expect(sortGroups(groups).map((g) => g.lines[0].id)).toEqual(["us-late", "us-recent", "new-them", "old-them"]);
  });

  it("uses the longest wait among a request's lines", () => {
    const groups = groupByRequest([
      line({ id: "x1", request_id: "x", waiting_on: "them" }), line({ id: "x2", request_id: "x", line_no: 2, waiting_on: "us", waiting_since: "2026-10-01" }),
      line({ id: "y", request_id: "y", waiting_on: "us", waiting_since: "2026-11-01" }),
    ]);
    expect(sortGroups(groups).map((g) => g.key)).toEqual(["x", "y"]);
  });
});

describe("filters and search", () => {
  const lines = [line({ id: "1", owner: "Alex", persona: "trader", size: "bulk" }), line({ id: "2", owner: "Sean", persona: null, size: "small" })];
  it("filters by owner, persona and size", () => {
    expect(filterOpen(lines, { owner: "Sean", persona: "all", size: "all" }).map((l) => l.id)).toEqual(["2"]);
    expect(filterOpen(lines, { owner: "all", persona: "trader", size: "all" }).map((l) => l.id)).toEqual(["1"]);
    expect(filterOpen(lines, { owner: "all", persona: "none", size: "all" }).map((l) => l.id)).toEqual(["2"]);
    expect(filterOpen(lines, { owner: "all", persona: "all", size: "bulk" }).map((l) => l.id)).toEqual(["1"]);
    expect(filterOpen(lines, { owner: "all", persona: "all", size: "all" })).toHaveLength(2);
  });

  it("finds Leaf 40 kWh however the kWh is spaced, in the product words", () => {
    expect(matchesQuery(line({ wants: "Nissan Leaf 40kWh pack" }), "leaf 40 kwh")).toBe(true);
    expect(matchesQuery(line({ wants: "pack", search: '["Nissan"] ["Leaf"] 40 kWh' }), "leaf 40 kWh")).toBe(true);
    expect(matchesQuery(line({ wants: "Zoe 52 kWh" }), "leaf 40 kwh")).toBe(false);
    expect(matchesQuery(line({}), "  ")).toBe(true);
  });

  it("reads the owner from the sign-in address", () => {
    expect(ownerFromEmail("Sean@rebattery.io")).toBe("Sean");
    expect(ownerFromEmail("mailvin-agent@rebattery.io")).toBeNull();
    expect(ownerFromEmail(null)).toBeNull();
  });
});

describe("labels", () => {
  it("shows what is left of a part-filled line", () => {
    expect(quantityLabel(line({ quantity: "150 packs", qty_unit: "packs", qty_total: 150, filled_qty: 50, remaining_qty: 100 }))).toBe("100 of 150 packs left");
    expect(quantityLabel(line({ quantity: "150 packs", qty_unit: "packs", qty_total: 150, filled_qty: 0, remaining_qty: 150 }))).toBe("Qty 150 packs");
    expect(quantityLabel(line({}))).toBe("Qty not stated");
  });

  it("marks a standing line amber after 3 months and flags one not yet confirmed Repeat", () => {
    const today = new Date("2026-12-17T10:00:00Z");
    expect(confirmedState(line({ repeat: true, last_confirmed_on: "2026-11-27" }), today)).toEqual({ text: "2026-11-27", stale: false, review: false });
    expect(confirmedState(line({ repeat: true, last_confirmed_on: "2026-07-30" }), today).stale).toBe(true);
    expect(confirmedState(line({ repeat: false, last_confirmed_on: null }), today)).toEqual({ text: "Never", stale: true, review: true });
  });

  it("names outcomes and reasons", () => {
    expect(outcomeLabel({ status: "filled", filled_short: true })).toBe("Filled, short");
    expect(outcomeLabel({ status: "not_filled", filled_short: false })).toBe("Not filled");
    expect(reasonLabel("price_gap")).toBe("Price gap");
    expect(reasonLabel("something_new")).toBe("Something new");
    expect(reasonLabel(null)).toBe("");
  });
});

describe("source", () => {
  it("flags a stated line with no link and no words, and never when the basis is unknown", () => {
    expect(lacksSource({ basis: "stated", evidence_url: null, evidence_quote: " " })).toBe(true);
    expect(lacksSource({ basis: "stated", evidence_url: "https://x.test", evidence_quote: null })).toBe(false);
    expect(lacksSource({ basis: null, evidence_url: null, evidence_quote: null })).toBe(false);
  });

  it("says Researched with the date checked, never as the buyer's word", () => {
    expect(sourceText(line({ basis: "researched", source_label: "Researched: example.com", evidence_checked_on: "2026-12-10" })))
      .toBe("Researched · example.com · checked 2026-12-10");
    expect(sourceText(line({ basis: "stated", source_label: "Website form" }))).toBe("Website form");
    expect(sourceText(line({ basis: null, source_label: null, channel: "web_form" }))).toBe("web form");
  });
});

describe("company split", () => {
  it("lists open first, then repeat, and only counts closed lines", () => {
    const split = splitForCompany([
      line({ id: "o" }), line({ id: "r", standing: true, repeat: true }), line({ id: "f", status: "filled" }), line({ id: "n", status: "not_filled" }),
    ]);
    expect(split.open.map((g) => g.lines[0].id)).toEqual(["o"]);
    expect(split.repeat.map((l) => l.id)).toEqual(["r"]);
    expect(split.history).toBe(2);
  });
});
