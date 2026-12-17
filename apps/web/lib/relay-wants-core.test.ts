import { describe, expect, it } from "vitest";
import { closePlan, outcomeWords, parseWantSize, wantRef } from "./relay-wants-core";

describe("closing a want from the chat", () => {
  it("closes a request as filled, or not filled with a reason, writing the legacy reason pages still read", () => {
    expect(closePlan("filled", "", false)).toEqual({ closed_reason: "bought_from_us", demand_status: "filled", demand_status_reason: null, filled_short: false });
    expect(closePlan("Filled", "", false, true)).toMatchObject({ demand_status: "filled", filled_short: true });
    expect(closePlan("not filled", "no supply", false)).toMatchObject({ closed_reason: "expired", demand_status: "not_filled", demand_status_reason: "no_supply" });
    expect(closePlan("not-filled", "Bought elsewhere", false)).toMatchObject({ closed_reason: "bought_elsewhere", demand_status_reason: "bought_elsewhere" });
    expect(closePlan("not_filled", "stopped_buying", false)).toMatchObject({ closed_reason: "no_longer_needed" });
  });

  it("refuses unknown words and says why", () => {
    expect(closePlan("won", "", false)).toEqual({ error: expect.stringContaining('"won" is not an outcome') });
    expect(closePlan("not_filled", "", false)).toEqual({ error: expect.stringContaining("needs a reason") });
    expect(closePlan("not_filled", "too busy", false)).toEqual({ error: expect.stringContaining('"too busy" is not a reason') });
    expect(closePlan("not_filled", "no_supply", false, true)).toEqual({ error: expect.stringContaining("short goes only with filled") });
  });

  it("keeps standing demand open unless the buyer stopped buying", () => {
    expect(closePlan("filled", "", true)).toHaveProperty("error");
    expect(closePlan("not_filled", "no_supply", true)).toHaveProperty("error");
    expect(closePlan("not_filled", "stopped_buying", true)).toMatchObject({ demand_status: "not_filled", demand_status_reason: "stopped_buying" });
  });

  it("reads sizes and codes as Alex types them", () => {
    expect(["bulk", " Small ", "UNKNOWN", "", undefined, "all"].map(parseWantSize)).toEqual(["bulk", "small", "unknown", "all", "all", "all"]);
    expect(parseWantSize("large")).toEqual({ error: expect.stringContaining('not "large"') });
    expect(["W-7f3a", " w-7F3A ", "7f3a", "dem_123"].map(wantRef)).toEqual(["W-7f3a", "w-7F3A", "W-7f3a", "dem_123"]);
  });

  it("says an outcome in words", () => {
    expect(outcomeWords("filled", null)).toBe("filled");
    expect(outcomeWords("filled", null, true)).toBe("filled, short of the full quantity");
    expect(outcomeWords("not_filled", "price_gap")).toBe("not filled (price gap)");
    expect(outcomeWords("archived", "duplicate")).toBe("archived");
  });
});
