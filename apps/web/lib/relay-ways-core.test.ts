import { describe, expect, it } from "vitest";
import { fillGaps, gapCount, hasGap, segments } from "./relay-ways-core";

const DRAFT = "Hi Sam,\n\nWe can source [BLANK: how many packs] as one lot, at [BLANK: your price per kWh].\n\nBest,\nAlex";

describe("gaps", () => {
  it("finds labelled gaps in order", () => {
    expect(gapCount(DRAFT)).toBe(2);
    expect(segments(DRAFT)).toEqual([
      { text: "Hi Sam,\n\nWe can source " },
      { gap: "how many packs", index: 0 },
      { text: " as one lot, at " },
      { gap: "your price per kWh", index: 1 },
      { text: ".\n\nBest,\nAlex" },
    ]);
  });

  it("reads a bare marker and the old all-capitals kind", () => {
    expect(segments("Price: [BLANK]. Date: [DELIVERY DATE].")).toEqual([
      { text: "Price: " }, { gap: "", index: 0 }, { text: ". Date: " }, { gap: "delivery date", index: 1 }, { text: "." },
    ]);
  });

  it("reads a marker the writer did not put quite right", () => {
    const loose: [string, string][] = [
      ["[BLANK - price]", "price"], ["[BLANK price]", "price"], ["[BLANK:]", ""], ["[ BLANK ]", ""], ["[ PRICE ]", "price"],
      ["[blank: which day]", "which day"], ["[BLANK: the price\nper kWh]", "the price per kWh"], [`[BLANK: ${"long ".repeat(30)}]`, "long ".repeat(30).trim()],
    ];
    for (const [marker, label] of loose) expect(segments(`At ${marker} now.`)).toEqual([{ text: "At " }, { gap: label, index: 0 }, { text: " now." }]);
  });

  it("takes a label with brackets of its own whole", () => {
    const text = "At [BLANK: price [GBP]] each.";
    expect(segments(text)).toEqual([{ text: "At " }, { gap: "price [GBP]", index: 0 }, { text: " each." }]);
    expect(fillGaps(text, ["£30"])).toBe("At £30 each.");
  });

  it("leaves ordinary brackets alone", () => {
    for (const text of ["See the list [1] below.", "The lot [ref a3f9] is ready.", "Thanks (and [sic] noted).", "Sent from the UK [GB]."]) {
      expect(hasGap(text)).toBe(false);
    }
  });

  it("fills only the gaps that have a value", () => {
    expect(fillGaps(DRAFT, ["about 100 packs", "  "])).toBe("Hi Sam,\n\nWe can source about 100 packs as one lot, at [BLANK: your price per kWh].\n\nBest,\nAlex");
    expect(hasGap(fillGaps(DRAFT, ["about 100 packs", "£28 per kWh"]))).toBe(false);
    expect(fillGaps(DRAFT, [])).toBe(DRAFT);
  });
});

