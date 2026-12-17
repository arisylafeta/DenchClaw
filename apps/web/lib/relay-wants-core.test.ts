import { describe, expect, it } from "vitest";
import { closePlan, isWantSize } from "./relay-wants-core";

describe("closing a want from the chat", () => {
  it("closes a request as filled, or not filled with a reason, writing the legacy reason pages still read", () => {
    expect(closePlan("filled", "", false)).toEqual({ status: "closed", closed_reason: "bought_from_us", demand_status: "filled", demand_status_reason: null, filled_short: false });
    expect(closePlan("filled", "", false, true)).toMatchObject({ demand_status: "filled", filled_short: true });
    expect(closePlan("not filled", "no supply", false)).toMatchObject({ closed_reason: "expired", demand_status: "not_filled", demand_status_reason: "no_supply" });
    expect(closePlan("not_filled", "bought_elsewhere", false)).toMatchObject({ closed_reason: "bought_elsewhere", demand_status_reason: "bought_elsewhere" });
    expect(closePlan("not_filled", "stopped_buying", false)).toMatchObject({ closed_reason: "no_longer_needed" });
  });

  it("refuses an unknown outcome or reason, and keeps a repeat line open unless the buyer stopped buying", () => {
    expect(closePlan("won", "", false)).toHaveProperty("error");
    expect(closePlan("not_filled", "too busy", false)).toHaveProperty("error");
    expect(closePlan("filled", "", true)).toHaveProperty("error");
    expect(closePlan("not_filled", "no_supply", true)).toHaveProperty("error");
    expect(closePlan("not_filled", "stopped_buying", true)).toMatchObject({ demand_status: "not_filled", demand_status_reason: "stopped_buying" });
  });

  it("knows the three sizes", () => {
    expect(["bulk", "small", "unknown", "big"].map(isWantSize)).toEqual([true, true, true, false]);
  });
});
