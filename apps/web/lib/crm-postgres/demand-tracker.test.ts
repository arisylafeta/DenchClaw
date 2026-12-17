import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { MatchRow, MatchesResult } from "../matches-types";

// The matcher is mocked: these tests check what the Demand page saves and shows, not how Matches ranks.
const ranked: { rows: MatchRow[]; need: number | null } = { rows: [], need: null };
vi.mock("./demand-matches-v2", () => ({
  demandMatchesV2: vi.fn(async (id: string) => id.startsWith("btd_dt_missing") ? null : ({
    id, kind: "demand", lotKey: { line: "", full: [], open: false }, rows: ranked.rows, considered: ranked.rows.length,
    blocked: null, errors: [], coverage: ranked.need ? { stated: 0, need: ranked.need, unstated: 0 } : null,
  } satisfies MatchesResult)),
}));

import { budgetLabel, savedFromRow, sortWants, toWant, wantStage, type Want } from "./demand-tracker";

const row = (key: string, extra: Partial<MatchRow> = {}): MatchRow => ({
  key, rank: 1, name: `Seller ${key}`, detail: "Marketplace listing", tags: ["marketplace"], reason: "Same model and kWh",
  checks: [], price: "€2,450", offer: null, companyId: null, personId: null, contact: null, stockId: null, ...extra,
});

describe("want labels", () => {
  it("writes a budget per pack, per kWh or per cell, and nothing when none was stated", () => {
    expect(budgetLabel(4000, "EUR", "pack")).toBe("€4,000");
    expect(budgetLabel(20, "EUR", "kWh")).toBe("€20 / kWh");
    expect(budgetLabel(0.3, "EUR", "cell")).toBe("€0.3 / cell");
    expect(budgetLabel(2200, "GBP", null)).toBe("£2,200");
    expect(budgetLabel(null, "EUR", "pack")).toBeNull();
    expect(budgetLabel(0, "EUR", "pack")).toBeNull();
  });

  it("gives a one-off want five plain stages and leaves a bulk want on its deal stage", () => {
    expect(wantStage("New", "open", "one_off", false)).toBe("New");
    expect(wantStage("New", "open", "one_off", true)).toBe("Answered");
    expect(wantStage("Offered", "open", "one_off", true)).toBe("Quoted");
    expect(wantStage("Paid", "open", "one_off", true)).toBe("Won");
    expect(wantStage("New", "closed", "one_off", true)).toBe("Lost");
    expect(wantStage("Negotiating", "open", "bulk", true)).toBe("Negotiating");
  });

  it("counts a want with no personal reply since it was asked as waiting on us", () => {
    const base = {
      id: "x", ref: "W-1a2b", lane: "one_off", party: "NGC Hybrid", email: "a@b.co", summary: "e-NV200 40 kWh", quantity: "1",
      location: "UK", source_label: "Sourcing request", source_kind: "import", observed_on: "2026-11-26", status: "open",
      stage: "New", next_action: null, owner: "Alex", waiting_on: null, waiting_since: null, max_price: "2500",
      price_currency: "GBP", price_unit: "pack", last_reply: null, last_heard: null, live: 2, best: "e-NV200 40 kWh", covers: 1, needed: 1, checked_at: null,
    };
    expect(toWant(base)).toMatchObject({ waiting_on: "us", waiting_since: "2026-11-26", stage: "New", budget: "£2,500", lane: "one_off" });
    expect(toWant({ ...base, last_reply: "2026-11-28" })).toMatchObject({ waiting_on: "them", waiting_since: "2026-11-28", stage: "Answered" });
    // They wrote back after our reply: on us again, from then.
    expect(toWant({ ...base, last_reply: "2026-11-28", last_heard: "2026-12-02" })).toMatchObject({ waiting_on: "us", waiting_since: "2026-12-02" });
    // A wait set by hand wins over the mail log.
    expect(toWant({ ...base, waiting_on: "them", waiting_since: "2026-12-01" })).toMatchObject({ waiting_on: "them", waiting_since: "2026-12-01" });
    expect(toWant({ ...base, lane: null })).toMatchObject({ lane: "bulk" });
  });

  it("puts the longest wait on us first, then the newest asks", () => {
    const want = (id: string, waiting_on: Want["waiting_on"], since: string, asked: string) =>
      ({ id, waiting_on, waiting_since: since, asked_on: asked } as Want);
    const order = sortWants([
      want("them-new", "them", "2026-12-04", "2026-12-04"), want("us-recent", "us", "2026-12-05", "2026-12-05"),
      want("us-old", "us", "2026-11-20", "2026-11-20"), want("them-old", "them", "2026-11-01", "2026-11-01"),
    ]).map((w) => w.id);
    expect(order).toEqual(["us-old", "us-recent", "them-new", "them-old"]);
  });

  it("saves a ranked row with its kind, units covered and whether it was already offered", () => {
    const grouped = row("group:stock:abc", { holds: "Kona 64 kWh packs · 4", group: { pack: "Kona 64 kWh", units: [{}, {}, {}, {}] } as MatchRow["group"] });
    expect(savedFromRow(grouped, 1, 10)).toMatchObject({ kind: "group", label: "Kona 64 kWh packs · 4", covers: 4, needed: 10, status: "suggested" });
    expect(savedFromRow(row("listing:l1", { offer: { id: "o1", stage: "offered", date: null } }), 2, null))
      .toMatchObject({ kind: "listing", status: "offered", rank: 2, covers: null });
  });
});

// Runs only against a disposable database: scripts/rebattery/crm-test-db.sh up prints the URL.
const TEST_URL = process.env.BULK_TRADES_TEST_DATABASE_URL;

describe.skipIf(!TEST_URL)("demand tracker on the database", () => {
  let pg: typeof import("../postgres");
  let tracker: typeof import("./demand-tracker");
  let sheet: typeof import("./bulk-sheet");

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_URL;
    // The label tests above loaded the pool before the URL was set; load it again on the test database.
    vi.resetModules();
    pg = await import("../postgres");
    tracker = await import("./demand-tracker");
    sheet = await import("./bulk-sheet");
  });

  beforeEach(async () => {
    await pg.queryPg(`
      delete from crm_bulk_listings where id like 'btd_dt_%';
      insert into crm_bulk_demand (id, buyer, email, wants, quantity, status, observed_on) values
        ('btd_dt_one', 'Private buyer', 'leaf@example.com', 'Nissan Leaf 40 kWh', '1', 'open', '2026-11-20'),
        ('btd_dt_bulk', 'ELG Battery', 'elg@example.com', 'Kona 64 kWh', '10', 'open', '2026-11-01');
      update crm_bulk_listings set lane = 'one_off' where id = 'btd_dt_one';
    `);
    ranked.rows = [];
    ranked.need = null;
  });

  afterAll(async () => {
    await pg.queryPg("delete from crm_bulk_listings where id like 'btd_dt_%'");
    await pg.pgPool.end();
  });

  it("gives every new want a W- code, and keeps one-off wants off Bulk Trades but on Demand", async () => {
    const codes = await pg.queryPg<{ id: string; ref: string }>("select id, ref from crm_bulk_listings where id like 'btd_dt_%' order by id");
    expect(codes.every((c) => /^W-[0-9a-f]{4,6}$/.test(c.ref))).toBe(true);
    expect(new Set(codes.map((c) => c.ref)).size).toBe(codes.length);

    const onSheet = (await sheet.listSheet()).map((r) => r.id).filter((id) => id.startsWith("btd_dt_"));
    expect(onSheet).toEqual(["btd_dt_bulk"]);
    const all = (await tracker.listWants("all")).map((w) => w.id).filter((id) => id.startsWith("btd_dt_"));
    expect(all.sort()).toEqual(["btd_dt_bulk", "btd_dt_one"]);
    expect((await tracker.listWants("one_off")).some((w) => w.id === "btd_dt_bulk")).toBe(false);

    const ref = codes.find((c) => c.id === "btd_dt_one")!.ref;
    expect((await tracker.findWant(ref.toLowerCase()))?.id).toBe("btd_dt_one");
  });

  it("saves the best matches, marks a new one New, and a vanished one gone without touching one that only slipped", async () => {
    ranked.need = 10;
    ranked.rows = [row("listing:a"), row("stock:b"), row("stock:c"), row("stock:d"), row("stock:e"), row("stock:f")];
    const first = await tracker.checkWant("btd_dt_bulk");
    expect(first?.matches.map((m) => m.key)).toEqual(["listing:a", "stock:b", "stock:c", "stock:d", "stock:e"]);
    expect(first?.matches.every((m) => m.is_new)).toBe(true);
    expect(first).toMatchObject({ found: 5, added: 5, gone: 0 });

    // b sells, f moves up into the best five, e drops below them but is still found: e must not show as gone.
    ranked.rows = [row("listing:a"), row("stock:c"), row("stock:d"), row("stock:f"), row("stock:g"), row("stock:e")];
    const second = await tracker.checkWant("btd_dt_bulk");
    const byKey = Object.fromEntries(second!.matches.map((m) => [m.key, m]));
    expect(byKey["stock:b"].status).toBe("gone");
    expect(byKey["stock:e"].status).toBe("suggested");
    expect(byKey["stock:f"].is_new).toBe(true);
    expect(byKey["stock:g"].is_new).toBe(true);
    expect(byKey["listing:a"].is_new).toBe(false);
    expect(second).toMatchObject({ added: 2, gone: 1 });

    const want = (await tracker.listWants("bulk")).find((w) => w.id === "btd_dt_bulk")!;
    expect(want.matches.live).toBe(6);
    expect(want.checked_at).not.toBeNull();
  });

  it("keeps an offered or bought status when the same match is found again", async () => {
    ranked.rows = [row("listing:a")];
    await tracker.checkWant("btd_dt_one");
    await pg.queryPg("update crm_demand_matches set status = 'declined' where demand_id = 'btd_dt_one' and match_key = 'listing:a'");
    const again = await tracker.checkWant("btd_dt_one");
    expect(again?.matches[0]).toMatchObject({ key: "listing:a", status: "declined", is_new: false });
  });

  it("checks never-checked wants in the background and reports new stock only for wants checked before", async () => {
    ranked.rows = [row("listing:a")];
    const first = await tracker.checkOpenWants("unchecked", 500);
    expect(first.checked).toBeGreaterThanOrEqual(2);
    expect(first.new_stock.filter((n) => n.wants === "Kona 64 kWh")).toEqual([]);
    expect((await tracker.checkOpenWants("unchecked", 500)).checked).toBe(0);
    ranked.rows = [row("listing:a"), row("stock:new-pack", { holds: "Kona 64 kWh packs · 6" })];
    const daily = await tracker.checkOpenWants("all", 500);
    expect(daily.new_stock.find((n) => n.wants === "Kona 64 kWh")?.items).toEqual(["Kona 64 kWh packs · 6"]);
  });

  it("writes a Monday digest from the same wants", async () => {
    ranked.rows = [];
    await tracker.checkWant("btd_dt_one");
    const text = await tracker.demandDigest(new Date("2026-12-07T08:00:00Z"));
    expect(text.split("\n")[0]).toMatch(/^Demand, week to Mon 7 Dec/);
    expect(text).toMatch(/waiting on us\. Oldest: W-[0-9a-f]+ /);
    expect(text).toMatch(/No match yet \(\d+\): .*Nissan Leaf 40 kWh/);
    expect(text).toMatch(/Say a code in Claude/);
  });

  it("asks a standing buyer to re-confirm once their last word is older than demand_reconfirm_after, and not before", async () => {
    // The rule and the interval live in demand_v.reconfirm_due; the digest only groups it per buyer.
    const reconfirmLine = async () => (await tracker.demandDigest(new Date("2026-12-07T08:00:00Z"))).split("\n").find((l) => l.startsWith("Ask to re-confirm")) ?? "";
    await pg.queryPg(`update crm_bulk_listings set repeat = true, repeat_quote = 'every month', repeat_confirmed_on = current_date - 20,
                        observed_on = current_date - 200, last_confirmed_on = current_date - 200 where id = 'btd_dt_bulk'`);
    expect(await reconfirmLine()).not.toContain("ELG Battery");
    await pg.queryPg(`update crm_bulk_listings set repeat_confirmed_on = (current_date - demand_reconfirm_after())::date where id = 'btd_dt_bulk'`);
    expect(await reconfirmLine()).toMatch(/ELG Battery \(1 line\)/);
    // the buyer speaks again, so the question goes away
    await pg.queryPg(`update crm_bulk_listings set repeat_confirmed_on = current_date where id = 'btd_dt_bulk'`);
    expect(await reconfirmLine()).not.toContain("ELG Battery");
  });

  it("answers null for a want that does not exist", async () => {
    expect(await tracker.checkWant("btd_dt_missing")).toBeNull();
  });
});
