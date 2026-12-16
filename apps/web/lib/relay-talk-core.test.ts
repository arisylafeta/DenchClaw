import { describe, expect, it } from "vitest";
import { hasPriceMarker, marks, priceMarker, readHistory, stockBlock } from "./relay-talk-core";
import type { StockFit } from "./relay-price-types";

const FIT: StockFit = {
  key: "bulk:41", label: "VW ID.3 62 kWh, 2020", kind: "supplier", supplier: { name: "Parts Roberto", country: "IT", email: "vendite@partsroberto.it" },
  kwh: 62, year: 2020, soh: null, cost: { amount: 4500, currency: "GBP" }, listed: null, href: null,
};

describe("the stock block", () => {
  it("says when nothing fits", () => {
    expect(stockBlock([])).toBe("Stock that fits: none found.");
  });
});

describe("marks", () => {
  const show = (before: string, after: string) => marks(before, after).map((m) => [after.slice(m.start, m.end), m.removed]);

  it("marks a changed phrase with what it replaced", () => {
    expect(show("Hi Ben,\n\nThanks for getting in touch.\n\nBest,\nAlex", "Hi Ben,\n\nGreat to hear from you.\n\nBest,\nAlex"))
      .toEqual([["Great to hear from you", "Thanks for getting in touch"]]);
  });

  it("marks an added sentence and a removed word", () => {
    expect(show("We have two packs.", "We have two packs. Happy to hold one.")).toEqual([["Happy to hold one.", ""]]);
    expect(show("We have two good packs.", "We have two packs.")).toEqual([["", "good"]]);
  });

  it("marks nothing when nothing changed", () => {
    expect(marks("Same text.", "Same text.")).toEqual([]);
  });

  it("marks separate changes separately", () => {
    expect(show("Hi Ben, the 62 kWh pack is ready on Monday.", "Hi Ben, the 58 kWh pack is ready on Friday.")).toEqual([["58", "62"], ["Friday", "Monday"]]);
  });
});

describe("history", () => {

  it("drops entries that aren't copies", () => {
    expect(readHistory([{ body: "a", at: "x", reason: 3, by: "who" }, { at: "x" }, "junk"])).toEqual([{ body: "a", at: "x", reason: "", by: "relay" }]);
  });
});

describe("price markers and kinds", () => {
  it("writes and finds the marker relay-price fills", () => {
    expect(priceMarker(FIT)).toBe("[BLANK: price for VW ID.3 62 kWh, 2020 (ref bulk:41)]");
    expect(hasPriceMarker("We have it at [BLANK: price for VW ID.3 62 kWh, 2020 (ref bulk:41)] collected.")).toBe(true);
    expect(hasPriceMarker("[BLANK: your price per kWh]")).toBe(false);
  });
});
