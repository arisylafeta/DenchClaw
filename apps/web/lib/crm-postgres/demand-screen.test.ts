import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// Runs only against a disposable database: scripts/rebattery/crm-test-db.sh up prints the URL.
const TEST_URL = process.env.BULK_TRADES_TEST_DATABASE_URL;

describe.skipIf(!TEST_URL)("demand screen reads on the database", () => {
  let pg: typeof import("../postgres");
  let screen: typeof import("./demand-screen");

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_URL;
    vi.resetModules();
    pg = await import("../postgres");
    screen = await import("./demand-screen");
  });

  beforeEach(async () => {
    await pg.queryPg(`
      delete from crm_bulk_listings where id like 'btd_ds_%';
      delete from crm_companies where id = 'co_ds_1';
      insert into crm_companies (id, name, persona, persona_source) values ('co_ds_1', 'Screen Test Co', 'trader', 'person');
      insert into crm_bulk_demand (id, buyer, email, wants, quantity, status, observed_on) values
        ('btd_ds_open', 'Screen Test Co', 'open@ds.example', 'Nissan Leaf 40 kWh packs', '2', 'open', '2026-12-01'),
        ('btd_ds_stand', 'Screen Test Co', 'stand@ds.example', 'Monthly LFP modules', '100', 'open', '2026-12-02'),
        ('btd_ds_done', 'Screen Test Co', 'done@ds.example', 'Zoe 52 kWh pack', '1', 'open', '2026-11-01'),
        ('btd_ds_arch', 'Screen Test Co', 'arch@ds.example', 'Research guess', '1', 'open', '2026-11-02');
      update crm_bulk_listings set company_id = 'co_ds_1' where id like 'btd_ds_%';
      -- a demand row inserted this way starts as a standing ask: only the one meant to be standing stays so
      update crm_bulk_listings set spec = (coalesce(spec, '{}'::jsonb) - 'basis') || '{"intent":"request"}' where id in ('btd_ds_open', 'btd_ds_done', 'btd_ds_arch');
      update crm_bulk_listings set spec = coalesce(spec, '{}'::jsonb) || '{"intent":"standing"}' where id = 'btd_ds_stand';
      update crm_bulk_listings set demand_status = 'not_filled', demand_status_reason = 'price_gap' where id = 'btd_ds_done';
      update crm_bulk_listings set demand_status = 'archived', demand_status_reason = 'research' where id = 'btd_ds_arch';
    `);
  });

  afterAll(async () => {
    await pg.queryPg("delete from crm_bulk_listings where id like 'btd_ds_%'; delete from crm_companies where id = 'co_ds_1'");
    await pg.pgPool.end();
  });

  const ids = (lines: { id: string }[]) => lines.map((l) => l.id).filter((id) => id.startsWith("btd_ds_")).sort();

  it("keeps standing lines out of Open, into Repeat, and closed lines into History; archived never shows", async () => {
    expect(ids(await screen.listDemandLines("open"))).toEqual(["btd_ds_open"]);
    expect(ids(await screen.listDemandLines("repeat"))).toEqual(["btd_ds_stand"]);
    const history = await screen.listDemandLines("history");
    expect(ids(history)).toEqual(["btd_ds_done"]);
    expect(history.find((l) => l.id === "btd_ds_done")).toMatchObject({ status: "not_filled", status_reason: "price_gap" });
  });

  it("gives an open line its request, size, persona, owner fields and a waiting state", async () => {
    const line = (await screen.listDemandLines("open")).find((l) => l.id === "btd_ds_open")!;
    expect(line).toMatchObject({ status: "open", persona: "trader", waiting_on: "us", standing: false });
    expect(line.request_id).toBeTruthy();
    expect(["bulk", "small", "unknown"]).toContain(line.size);
    expect(line.search).toBeTypeOf("string");
  });

  it("returns all three views in one call, with the mail pass only on Open lines", async () => {
    const all = await screen.listAllDemandLines();
    expect(ids(all.open)).toEqual(["btd_ds_open"]);
    expect(ids(all.repeat)).toEqual(["btd_ds_stand"]);
    expect(ids(all.history)).toEqual(["btd_ds_done"]);
    // Repeat and History do not read waiting-on state, so they carry none rather than a guess from skipped mail
    expect(all.repeat.find((l) => l.id === "btd_ds_stand")).toMatchObject({ waiting_on: null, waiting_since: null });
    expect(all.history.find((l) => l.id === "btd_ds_done")).toMatchObject({ waiting_on: null, waiting_since: null });
    expect(all.open.find((l) => l.id === "btd_ds_open")?.waiting_on).toBe("us");
  });

  it("reads a company's lines without archived ones, and its strip from company_summary_v", async () => {
    expect(ids(await screen.companyDemandLines("co_ds_1"))).toEqual(["btd_ds_done", "btd_ds_open", "btd_ds_stand"]);
    const strip = await screen.companyStrip("co_ds_1");
    expect(strip).toMatchObject({ persona: "trader", open_requests: 2, repeat_lines: 0, deals_paid: 0 });
    expect(await screen.companyStrip("co_missing")).toBeNull();
  });

  it("reads the real source columns from demand_v, and shows archived lines in no view whatever their basis", async () => {
    await pg.queryPg(`
      update crm_demand_requests set basis = 'researched', evidence_url = 'https://www.example.com/page', evidence_checked_on = '2026-12-10'
        where id = (select request_id from crm_bulk_listings where id = 'btd_ds_arch');
      update crm_demand_requests set evidence_quote = 'We need Leaf packs'
        where id = (select request_id from crm_bulk_listings where id = 'btd_ds_open')`);
    const open = (await screen.listDemandLines("open")).find((l) => l.id === "btd_ds_open")!;
    expect(open.evidence_quote).toBe("We need Leaf packs");
    expect(open.source).toBeTypeOf("string");
    const plain = (await screen.listDemandLines("repeat")).find((l) => l.id === "btd_ds_stand")!;
    expect(plain.evidence_url ?? plain.evidence_quote).toBeNull();
    for (const view of ["open", "repeat", "history"] as const) {
      expect(ids(await screen.listDemandLines(view))).not.toContain("btd_ds_arch");
    }
    expect(ids(await screen.companyDemandLines("co_ds_1"))).not.toContain("btd_ds_arch");
    // a request that turns researched archives its open lines (the database's rule); the views then drop them by status alone
    await pg.queryPg(`update crm_demand_requests set basis = 'researched', evidence_url = 'https://www.example.com/x'
      where id = (select request_id from crm_bulk_listings where id = 'btd_ds_open')`);
    expect(ids(await screen.listDemandLines("open"))).not.toContain("btd_ds_open");
    expect(ids(await screen.companyDemandLines("co_ds_1"))).not.toContain("btd_ds_open");
  });

  it("does not write: no row changes after reading every view", async () => {
    const before = await pg.queryPg<{ n: string }>("select count(*)::text as n from crm_demand_match_runs");
    for (const view of ["open", "repeat", "history"] as const) await screen.listDemandLines(view);
    const after = await pg.queryPg<{ n: string }>("select count(*)::text as n from crm_demand_match_runs");
    expect(after[0].n).toBe(before[0].n);
  });
});
