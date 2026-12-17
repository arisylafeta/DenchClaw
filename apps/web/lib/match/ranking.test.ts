import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { FRESHNESS, freshnessOf, monthsBefore, standingReconfirmDue, STANDING_FRESH_MONTHS } from "./ranking";

describe("the standing re-confirm rule in TypeScript", () => {
  it("counts calendar months back and clamps to the month's end", () => {
    expect(monthsBefore("2026-12-17", 3)).toBe("2026-09-17");
    expect(monthsBefore("2026-05-31", 3)).toBe("2026-02-28");
    expect(monthsBefore("2028-05-31", 3)).toBe("2028-02-29");
    expect(monthsBefore("2027-01-15", 3)).toBe("2026-10-15");
  });

  it("is due on the boundary day itself and not the day after", () => {
    expect(standingReconfirmDue("2026-09-17", "2026-12-17")).toBe(true);
    expect(standingReconfirmDue("2026-09-18", "2026-12-17")).toBe(false);
  });

  it("makes a standing line confirmed until then, then older", () => {
    expect(freshnessOf({ kind: "standing", lastSeen: "2026-09-18" }, "2026-12-17")).toBe(FRESHNESS.standingConfirmed);
    expect(freshnessOf({ kind: "standing", lastSeen: "2026-09-17" }, "2026-12-17")).toBe(FRESHNESS.standingOlder);
    expect(freshnessOf({ kind: "standing", lastSeen: "" }, "2026-12-17")).toBe(FRESHNESS.standingOlder);
  });
});

// Fails if SQL demand_reconfirm_after() (migration 143) and the TypeScript copy ever drift apart.
const TEST_URL = process.env.BULK_TRADES_TEST_DATABASE_URL;
describe.skipIf(!TEST_URL)("the TypeScript re-confirm rule matches demand_reconfirm_after()", () => {
  let pg: typeof import("../postgres");
  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_URL;
    vi.resetModules();
    pg = await import("../postgres");
  });
  afterAll(async () => { await pg.pgPool.end(); });

  it("gives the same cutoff date for every day of two years", async () => {
    const rows = await pg.queryPg<{ d: string; cutoff: string }>(
      `select d::date::text as d, (d::date - demand_reconfirm_after())::date::text as cutoff
       from generate_series(date '2026-01-01', date '2028-01-01', interval '1 day') d`);
    expect(rows.length).toBeGreaterThan(700);
    expect(rows.filter((r) => monthsBefore(r.d, STANDING_FRESH_MONTHS) !== r.cutoff)).toEqual([]);
  });
});
