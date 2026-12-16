import { describe, expect, it } from "vitest";
import { londonWallToUtc, sendAtProblem } from "./relay-send-time";

describe("londonWallToUtc", () => {
  it("uses GMT in winter and BST in summer", () => {
    expect(londonWallToUtc("2026-11-09", "08:00").toISOString()).toBe("2026-11-09T08:00:00.000Z");
    expect(londonWallToUtc("2026-07-06", "08:00").toISOString()).toBe("2026-07-06T07:00:00.000Z");
  });
});

describe("sendAtProblem", () => {
  it("refuses the past and the far future", () => {
    const now = new Date("2026-11-08T22:00:00Z");
    expect(sendAtProblem(new Date("2026-11-08T21:00:00Z"), now)).toMatch(/future/);
    expect(sendAtProblem(new Date("2027-03-01T08:00:00Z"), now)).toMatch(/60 days/);
    expect(sendAtProblem(new Date("2026-11-09T08:00:00Z"), now)).toBeNull();
  });
});

