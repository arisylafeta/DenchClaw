import { describe, expect, it } from "vitest";
import { moneyIn } from "./relay-checks";

describe("relay checks", () => {
  it("keeps money figures as written", () => {
    expect(moneyIn("Between £1,200 and £2,000. Then €30k, or £1,200.")).toEqual(["£1,200", "£2,000", "€30k"]);
    expect(moneyIn("no figures")).toEqual([]);
  });
});

