import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { partKey } from "@/lib/commercial-stock";
import { broaderKeysFor, productKeyFor, productKeysFor } from "@/lib/match/product-key-for";

// Runs only against a disposable database: scripts/rebattery/crm-test-db.sh up prints the URL.
const TEST_URL = process.env.BULK_TRADES_TEST_DATABASE_URL;

type Line = {
  company_id: string;
  person_id: string | null;
  kind: string;
  ownership: string;
  product_key: string;
  product_key_level: string | null;
  make: string | null;
  model: string | null;
  format: string | null;
  chemistry: string | null;
  quantity: string | number | null;
  quantity_unit: string | null;
  quantity_basis: string | null;
  price: string | number | null;
  price_currency: string | null;
  price_unit: string | null;
  price_basis: string | null;
  first_seen: string;
  last_seen: string;
  expires_on: string | null;
  source_refs: string[];
  decline_reason: string | null;
  demand_id: string | null;
  offer_id: string | null;
};

describe.skipIf(!TEST_URL)("buyer interest sync", () => {
  let pg: typeof import("../postgres");
  let demand: typeof import("./bulk-demand");
  let offers: typeof import("./bulk-offers");
  const run = Math.random().toString(36).slice(2, 8);
  const id = (value: string) => `${value}_${run}`;

  const in18Months = async () =>
    (await pg.queryPg<{ d: string }>(`select buyer_interest_asked_before_until(current_date)::text as d`))[0].d;

  const lines = async (where: string, params: unknown[] = []) =>
    pg.queryPg<Line>(
      `select company_id, person_id, kind, ownership, product_key, product_key_level, make, model, format, chemistry,
         quantity::float8 as quantity, quantity_unit, quantity_basis, price::float8 as price,
         price_currency, price_unit, price_basis, first_seen::text, last_seen::text, expires_on::text,
         source_refs, decline_reason, demand_id, offer_id
       from buyer_interest where ${where} order by product_key, kind`,
      params);

  // Standing demand rows must state a basis (migration 061); the writers always set one.
  const withBasis = (kind: "demand" | "supply", spec: Record<string, unknown>) =>
    kind === "demand" && spec.intent === "standing" && spec.basis === undefined ? { ...spec, basis: "stated" } : spec;

  const listing = (lid: string, kind: "demand" | "supply", companyId: string | null, spec: Record<string, unknown>,
    extra: { status?: string; reason?: string | null; quantity?: string | null; context?: Record<string, unknown>; observedOn?: string } = {}) =>
    pg.queryPg<{ id: string }>(
      `insert into crm_bulk_listings (id, kind, party, company_id, summary, status, closed_reason, observed_on, quantity, spec, context)
       values ($1, $2, $3, $4, $3, $5, $6, $7, $8, $9::jsonb, $10::jsonb) returning id`,
      [lid, kind, `Party ${lid}`, companyId, extra.status ?? "open", extra.reason ?? null, extra.observedOn ?? "2026-11-01",
        extra.quantity ?? null, JSON.stringify(withBasis(kind, spec)), JSON.stringify(extra.context ?? {})]);

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_URL;
    pg = await import("../postgres");
    demand = await import("./bulk-demand");
    offers = await import("./bulk-offers");
    for (const company of ["buyer1", "buyer2", "buyer3", "buyer4"]) {
      await pg.queryPg(`insert into crm_companies (id, name) values ($1, $1)`, [id(company)]);
    }
  });

  afterAll(async () => {
    if (!pg) {return;}
    await pg.queryPg(`delete from buyer_interest where company_id like $1`, [`%_${run}`]);
    await pg.queryPg(`delete from buyer_interest_suppressed where company_id like $1`, [`%_${run}`]);
    await pg.queryPg(`delete from buyer_interest_sync_errors where source_id like $1`, [`%_${run}`]);
    await pg.queryPg(`delete from crm_bulk_listings where id like $1`, [`%_${run}`]);
    await pg.queryPg(`delete from crm_companies where id like $1`, [`%_${run}`]);
    await pg.pgPool.end();
  });

  it("turns an open ask into one line per product with its facts, quantity, price and needed-by date", async () => {
    await listing(id("d1"), "demand", id("buyer1"), {
      intent: "request", formats: ["Packs"], chemistries: ["LFP"], kwh_min: 50, kwh_max: 60,
      volume: 12, volume_unit: "packs", max_price: 95, price_currency: "EUR", price_unit: "kWh",
      needed_by: "2026-12-01", confirmed_on: "2026-11-02",
    }, { observedOn: "2026-11-01" });

    const rows = await lines("demand_id = $1", [id("d1")]);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      kind: "ask", ownership: "synced", product_key: "broad:lfp-packs", product_key_level: "broad",
      format: "pack", chemistry: "LFP", quantity: 12, quantity_unit: "packs", quantity_basis: "stated",
      price: 95, price_currency: "EUR", price_unit: "kWh", price_basis: "target",
      first_seen: "2026-11-01", last_seen: "2026-11-02", expires_on: "2026-12-01",
    });
    expect(rows[0].source_refs).toEqual([`crm:${id("d1")}`]);
  });

  it("holds one line per stated format and merges a repeat instead of duplicating", async () => {
    await listing(id("d2"), "demand", id("buyer1"), {
      intent: "standing", formats: ["Packs", "Modules"], chemistries: ["NMC"], volume: 4, volume_unit: "packs",
    });
    const before = await lines("demand_id = $1", [id("d2")]);
    expect(before.map((row) => row.product_key)).toEqual(["broad:nmc-modules", "broad:nmc-packs"]);
    await pg.queryPg(`update crm_bulk_listings set spec = spec || '{"volume": 6}'::jsonb where id = $1`, [id("d2")]);
    await pg.queryPg(`select buyer_interest_sync_demand_row($1)`, [id("d2")]);
    const after = await lines("demand_id = $1", [id("d2")]);
    expect(after).toHaveLength(2);
    expect(after.every((row) => row.quantity === 6)).toBe(true);
  });

  it("replaces the ask with bought when the demand closes, and with nothing when it ended without us", async () => {
    await listing(id("d3"), "demand", id("buyer2"), {
      intent: "request", makes: ["Kia"], models: ["Niro"], formats: ["Packs"], volume: 2, volume_unit: "packs", needed_by: "2026-12-01",
    });
    await pg.queryPg(`update crm_bulk_listings set status = 'closed', closed_reason = 'bought_from_us' where id = $1`, [id("d3")]);
    // Filled: kept as bought for an exact product, with the 18 months running from the close.
    expect(await lines("demand_id = $1", [id("d3")])).toMatchObject([{ kind: "bought", expires_on: await in18Months() }]);

    const other = id("d4");
    await listing(other, "demand", id("buyer2"), { intent: "request", makes: ["Kia"], models: ["Niro"], formats: ["Packs"] });
    await pg.queryPg(`update crm_bulk_listings set status = 'closed', closed_reason = 'bought_elsewhere' where id = $1`, [other]);
    // A request that ended without us is not a decline: it is asked before, never a declined line.
    expect(await lines("demand_id = $1", [other])).toMatchObject([{ kind: "ask", expires_on: await in18Months() }]);
    expect(await lines("demand_id = $1 and closed_on is not null", [other])).toHaveLength(1);
    // A broad product (chemistry and format) names nothing to ask again about: it is not kept.
    const broad = id("d4b");
    await listing(broad, "demand", id("buyer2"), { intent: "request", formats: ["Packs"], chemistries: ["NMC"] });
    await pg.queryPg(`update crm_bulk_listings set status = 'closed', closed_reason = 'bought_elsewhere' where id = $1`, [broad]);
    expect(await lines("demand_id = $1", [broad])).toEqual([]);

    // Reopening replaces the outcome with the ask again.
    await pg.queryPg(`update crm_bulk_listings set status = 'open', closed_reason = null where id = $1`, [other]);
    expect(await lines("demand_id = $1", [other])).toMatchObject([{ kind: "ask" }]);
  });

  it("keeps an expired ask as asked before rather than turning it into a decision", async () => {
    await listing(id("d5"), "demand", id("buyer3"), {
      intent: "request", makes: ["Kia"], models: ["Soul"], formats: ["Packs"], needed_by: "2026-11-30",
    });
    await pg.queryPg(`update crm_bulk_listings set status = 'closed', closed_reason = 'expired' where id = $1`, [id("d5")]);
    const rows = await lines("demand_id = $1", [id("d5")]);
    expect(rows).toHaveLength(1);
    // An expired (lapsed) ask is asked before: closed_on says so, and it ages out 18 months after the close.
    expect(rows[0]).toMatchObject({ kind: "ask", expires_on: await in18Months() });
  });

  it("drops the lines for a bookkeeping close (duplicate, moved to a profile, converted to supply)", async () => {
    await listing(id("d6"), "demand", id("buyer3"), { intent: "standing", formats: ["Cells"], chemistry: "LFP" });
    expect(await lines("demand_id = $1", [id("d6")])).toHaveLength(1);
    await pg.queryPg(`update crm_bulk_listings set status = 'closed', closed_reason = 'duplicate' where id = $1`, [id("d6")]);
    expect(await lines("demand_id = $1", [id("d6")])).toEqual([]);
  });

  it("writes the same key the TypeScript builder computes", async () => {
    const spec = { intent: "standing", makes: ["Polestar"], model: "2", formats: ["Packs"], chemistries: ["NMC"], kwh_min: 78, kwh_max: 78 };
    await listing(id("d7"), "demand", id("buyer4"), spec);
    const [row] = await lines("demand_id = $1", [id("d7")]);
    const facts = { make: "Polestar", model: "2", format: "Packs", chemistry: "NMC", kwhMin: 78, kwhMax: 78 };
    expect(row.product_key).toBe(productKeyFor(facts));
    expect(row.product_key).toBe("model:polestar-2-78kwh");
    expect(row.product_key_level).toBe("model");

    // A reviewed pack family is a TS-only upgrade of a SQL line: the builder's roll-up must still contain the SQL key,
    // so filling pack keys later only ever makes a line more specific.
    const familySpec = { intent: "request", makes: ["Hyundai"], model: "Ioniq 5", formats: ["Packs"], chemistries: ["NMC"], kwh_min: 73, kwh_max: 73 };
    await listing(id("d8"), "demand", id("buyer4"), familySpec);
    const [familyRow] = await lines("demand_id = $1", [id("d8")]);
    expect(familyRow.product_key).toBe("model:hyundai-ioniq5-72.6kwh");
    expect(broaderKeysFor({
      make: "Hyundai", model: "Ioniq 5", format: "Packs", chemistry: "NMC", kwhMin: 73, kwhMax: 73,
    })).toContain(familyRow.product_key);

    // Aliases and accents fold the same way on both sides, so a later pack fill never rewrites a different make.
    for (const [make, model, kwh, expected] of [["VW", "e-Golf", 36, "model:volkswagen-egolf-36kwh"],
      ["Škoda", "Citigo", 36, "model:skoda-citigo-36kwh"], ["Mercedes", "EQB", 66, "model:mercedes-benz-eqb-66kwh"]] as const) {
      const lid = id(`alias_${make}`);
      await listing(lid, "demand", id("buyer4"), { intent: "standing", makes: [make], model, formats: ["Packs"], chemistries: ["NMC"], kwh_min: kwh, kwh_max: kwh });
      const [line] = await lines("demand_id = $1", [lid]);
      expect(line.product_key).toBe(expected);
      expect(productKeyFor({ make, model, format: "Packs", chemistry: "NMC", kwhMin: kwh, kwhMax: kwh })).toBe(expected);
    }
  });

  it("keys a model with no single kWh figure at model level, the same way in SQL and in the TypeScript builder", async () => {
    const sqlKey = async (facts: Record<string, unknown>) =>
      (await pg.queryPg<{ key: string }>("select buyer_interest_product_key($1::jsonb) as key", [JSON.stringify(facts)]))[0].key;
    const cases: [string, Record<string, unknown>, Parameters<typeof productKeyFor>[0], string][] = [
      ["model alone", { make: "Kia", model: "EV3" }, { make: "Kia", model: "EV3" }, "model:kia-ev3"],
      ["capacity and pack words in the text", { make: "Kia", model: "Kia EV3 81.4 kWh pack" }, { make: "Kia", model: "Kia EV3 81.4 kWh pack" }, "model:kia-ev3"],
      ["a group alias make", { make: "VW", model: "ID.3", format: "module" }, { make: "VW", model: "ID.3", format: "module" }, "model:volkswagen-id3"],
      ["a range", { make: "Hyundai", model: "Ioniq 5", kwh_min: 50, kwh_max: 60 }, { make: "Hyundai", model: "Ioniq 5", kwhMin: 50, kwhMax: 60 }, "model:hyundai-ioniq5"],
      ["no make", { model: "Bolt" }, { model: "Bolt" }, "broad:any-batteries"],
      ["a prose model", { make: "BMW", model: "hybrid 2015-2022 (225xe, 330e)" }, { make: "BMW", model: "hybrid 2015-2022 (225xe, 330e)" }, "broad:bmw-any-batteries"],
      ["a part number wins", { make: "Hyundai", model: "Kona", part_numbers: ["37501-GI300"] }, { make: "Hyundai", model: "Kona", partNumbers: ["37501-GI300"] }, "part:37501GI300"],
    ];
    for (const [label, sql, ts, expected] of cases) {
      expect({ label, sql: await sqlKey(sql) }).toEqual({ label, sql: expected });
      // A reviewed pack family may upgrade a SQL model line later, but the SQL key stays in the roll-up.
      expect({ label, ts: broaderKeysFor(ts) }).toEqual({ label, ts: expect.arrayContaining([expected]) });
    }
  });

  it("keeps a flexible price only beside a target price, and never below it", async () => {
    const base = ["interest", "mastered", "bi_pm_", "model:kia-ev3"] as const;
    const insert = (suffix: string, price: number | null, max: number | null) => pg.queryPg(
      `insert into buyer_interest (id, company_id, kind, ownership, product_key, first_seen, last_seen, price, price_currency, price_unit, price_basis, price_max)
       values ($1, $2, $3, $4, $5, '2026-11-01', '2026-11-01', $6, $7, $8, $9, $10)`,
      [`${base[2]}${suffix}`, id("buyer1"), base[0], base[1], `${base[3]}-${suffix}`, price, price == null ? null : "USD", price == null ? null : "kWh", price == null ? null : "target", max]);
    await insert("ok", 30, 50);
    await expect(insert("below", 30, 20)).rejects.toThrow(/price_max_check/);
    await expect(insert("orphan", null, 50)).rejects.toThrow(/price_max_check/);
    const [row] = await pg.queryPg<{ price: string; price_max: string; price_basis: string }>("select price, price_max, price_basis from buyer_interest where id = $1", [`${base[2]}ok`]);
    expect(row).toEqual({ price: "30", price_max: "50", price_basis: "target" });
  });

  it("syncs through the app's demand writers (addDemand, closeDemand)", async () => {
    const [user] = await pg.queryPg<{ id: string }>(
      `insert into crm_users (email, display_name, password_hash)
       values ('interest-' || gen_random_uuid() || '@example.test', 'Alex', 'x') returning id`);
    const ask = await demand.addDemand({
      buyer: "App Buyer", wants: "LFP packs", kind: "request", company_id: id("buyer1"),
      spec: { formats: ["Packs"], chemistries: ["LFP"], volume: 3, volume_unit: "packs" }, needed_by: "2026-12-15",
    }, user.id);
    expect(await lines("demand_id = $1", [ask.id])).toMatchObject([{ kind: "ask", product_key: "broad:lfp-packs", quantity: 3 }]);
    await demand.closeDemand(ask.id, "bought_elsewhere");
    expect(await lines("demand_id = $1", [ask.id])).toEqual([]);
  });

  it("records a buyer offer's paid and declined stages, replacing the earlier outcome", async () => {
    await listing(id("s1"), "supply", null, { volume_unit: "packs" }, { quantity: "40 packs", observedOn: "2026-10-20" });
    await pg.queryPg(
      `insert into crm_bulk_listing_fields (bulk_listing_id, field_key, value, status, visibility)
       values ($1, 'make', 'Kia', 'confirmed', 'teaser'), ($1, 'model', 'Niro', 'confirmed', 'teaser'),
              ($1, 'chemistry', 'NMC', 'confirmed', 'teaser'), ($1, 'format', 'packs', 'confirmed', 'teaser'),
              ($1, 'capacity_kwh', '64', 'confirmed', 'teaser')`,
      [id("s1")]);
    await pg.queryPg(
      `insert into crm_bulk_offers (id, bulk_listing_id, role, company_id, name, stage, terms)
       values ($1, $2, 'counterparty', $3, 'Offer Buyer', 'paid',
         '{"amount": 4500, "currency": "EUR", "unit": "pack"}'::jsonb)`,
      [id("o1"), id("s1"), id("buyer1")]);

    const bought = await lines("offer_id = $1", [id("o1")]);
    expect(bought).toHaveLength(1);
    expect(bought[0]).toMatchObject({
      kind: "bought", ownership: "synced", product_key: "model:kia-niro-64kwh", quantity: 40, quantity_unit: "packs",
      price: 4500, price_currency: "EUR", price_unit: "pack", price_basis: "paid", first_seen: "2026-10-20",
    });
    expect(bought[0].source_refs).toEqual([`crm:${id("o1")}`, `crm:${id("s1")}`]);

    await offers.updateOffer(id("s1"), id("o1"), { stage: "declined", declinedReason: "logistics" }, null);
    const declined = await lines("offer_id = $1", [id("o1")]);
    expect(declined).toHaveLength(1);
    expect(declined[0]).toMatchObject({ kind: "declined", decline_reason: "logistics", price_basis: "bid" });

    // Back to an open stage: no outcome line any more.
    await offers.updateOffer(id("s1"), id("o1"), { stage: "negotiating" }, null);
    expect(await lines("offer_id = $1", [id("o1")])).toEqual([]);
  });

  it("ignores our own side of a listing and offers on demand listings", async () => {
    await listing(id("d9"), "demand", id("buyer2"), { intent: "request", formats: ["Packs"], chemistries: ["LFP"] });
    await listing(id("s2"), "supply", null, {});
    await pg.queryPg(
      `insert into crm_bulk_offers (id, bulk_listing_id, role, company_id, stage)
       values ($1, $2, 'contact', $3, 'paid'), ($4, $5, 'counterparty', $3, 'paid')`,
      [id("o2"), id("s2"), id("buyer2"), id("o3"), id("d9")]);
    expect(await lines("offer_id = any($1::text[]) or demand_id = $2", [[id("o2"), id("o3")], id("d9")]))
      .toMatchObject([{ kind: "ask" }]);
  });

  it("removes a line for product facts the row no longer states", async () => {
    await listing(id("d11"), "demand", id("buyer1"), { intent: "request", formats: ["Packs"], chemistries: ["LFP"] });
    expect((await lines("demand_id = $1", [id("d11")])).map((row) => row.product_key)).toEqual(["broad:lfp-packs"]);

    // LFP -> NMC: the LFP line is stale and must not survive its source fact.
    await pg.queryPg(`update crm_bulk_listings set spec = jsonb_set(spec, '{chemistries}', '["NMC"]'::jsonb) where id = $1`,
      [id("d11")]);
    expect((await lines("demand_id = $1", [id("d11")])).map((row) => row.product_key)).toEqual(["broad:nmc-packs"]);
  });

  it("fans every stated make out, keeps one make's chemistries paired, and does not cross several makes with several chemistries", async () => {
    await listing(id("d12"), "demand", id("buyer1"), {
      intent: "request", makes: ["Toyota or Lexus", "Stellantis"], chemistries: ["NMC", "LFP"], formats: ["Packs"],
    });
    const rows = await lines("demand_id = $1", [id("d12")]);
    expect(rows.map((row) => row.product_key)).toEqual(["broad:stellantis-any-packs", "broad:toyota-or-lexus-any-packs"]);
    expect(rows.map((row) => row.chemistry)).toEqual([null, null]);

    // Dropping a make drops its lines, keeping the other make's.
    await pg.queryPg(`update crm_bulk_listings set spec = jsonb_set(spec, '{makes}', '["Stellantis"]'::jsonb) where id = $1`,
      [id("d12")]);
    expect((await lines("demand_id = $1", [id("d12")])).map((row) => row.product_key))
      .toEqual(["broad:stellantis-lfp-packs", "broad:stellantis-nmc-packs"]);
  });

  it("caps a very broad ask at 12 lines and records the truncation", async () => {
    await listing(id("d13"), "demand", id("buyer4"), {
      intent: "request", makes: ["Toyota", "Stellantis", "Hyundai", "Kia", "Ford", "Fiat", "Audi", "BMW", "Mini", "Renault", "Dacia", "Volvo", "Skoda"],
      chemistries: ["NMC"], formats: ["Packs"],
    });
    expect(await lines("demand_id = $1", [id("d13")])).toHaveLength(12);
    const [error] = await pg.queryPg<{ operation: string; message: string }>(
      `select operation, message from buyer_interest_sync_errors where source_id = $1 and operation = 'truncated'`,
      [id("d13")]);
    expect(error.message).toContain("12 of 13");
  });

  it("moves a synced line to the company the source now names", async () => {
    await listing(id("d14"), "demand", id("buyer1"), { intent: "request", formats: ["Packs"], chemistries: ["LFP"] });
    await pg.queryPg(`update crm_bulk_listings set company_id = $2 where id = $1`, [id("d14"), id("buyer2")]);
    const rows = await lines("demand_id = $1", [id("d14")]);
    expect(rows).toHaveLength(1);
    expect(rows[0].company_id).toBe(id("buyer2"));
  });

  it("moves an offer line when the counterparty company changes", async () => {
    await listing(id("s3"), "supply", null, { makes: ["Kia"], formats: ["Packs"] }, { quantity: "4 packs" });
    await pg.queryPg(
      `insert into crm_bulk_offers (id, bulk_listing_id, role, company_id, name, stage)
       values ($1, $2, 'counterparty', $3, 'Offer Buyer', 'paid')`,
      [id("o4"), id("s3"), id("buyer1")]);
    expect((await lines("offer_id = $1", [id("o4")]))[0].company_id).toBe(id("buyer1"));
    await pg.queryPg(`update crm_bulk_offers set company_id = $2 where id = $1`, [id("o4"), id("buyer3")]);
    expect((await lines("offer_id = $1", [id("o4")]))[0].company_id).toBe(id("buyer3"));
  });

  it("records a purchase whose listing states no product instead of writing an empty bucket", async () => {
    await listing(id("s5"), "supply", null, {}, { quantity: "4 packs" });
    await pg.queryPg(
      `insert into crm_bulk_offers (id, bulk_listing_id, role, company_id, name, stage)
       values ($1, $2, 'counterparty', $3, 'Offer Buyer', 'paid')`,
      [id("o7"), id("s5"), id("buyer1")]);
    expect(await lines("offer_id = $1", [id("o7")])).toEqual([]);
    const notes = await pg.queryPg<{ operation: string; message: string }>(
      `select operation, message from buyer_interest_sync_errors where source_id = $1`, [id("o7")]);
    expect(notes).toHaveLength(1);
    expect(notes[0].operation).toBe("no_product_facts");
    expect(notes[0].message).toContain(id("s5"));
  });

  it("treats signed and invoiced counterparty offers as bought, and contract_out as nothing", async () => {
    await listing(id("s4"), "supply", null, { makes: ["Kia"], model: "Niro", chemistries: ["NMC"], formats: ["Packs"] });
    await pg.queryPg(
      `insert into crm_bulk_offers (id, bulk_listing_id, role, company_id, name, stage)
       values ($1, $2, 'counterparty', $3, 'Buyer', 'contract_out'), ($4, $2, 'counterparty', $5, 'Buyer', 'signed')`,
      [id("o5"), id("s4"), id("buyer4"), id("o6"), id("buyer3")]);
    expect(await lines("offer_id = $1", [id("o5")])).toEqual([]);
    expect(await lines("offer_id = $1", [id("o6")])).toMatchObject([{ kind: "bought" }]);

    await offers.updateOffer(id("s4"), id("o6"), { stage: "invoiced" }, null);
    expect(await lines("offer_id = $1", [id("o6")])).toMatchObject([{ kind: "bought" }]);
  });

  it("removes the lines when a demand row stops being a demand", async () => {
    await listing(id("d15"), "demand", id("buyer2"), { intent: "request", formats: ["Packs"], chemistries: ["LFP"] });
    expect(await lines("demand_id = $1", [id("d15")])).toHaveLength(1);
    await pg.queryPg(`update crm_bulk_listings set kind = 'supply' where id = $1`, [id("d15")]);
    expect(await lines("demand_id = $1", [id("d15")])).toEqual([]);
  });

  it("keeps the ask, not the old decision, when a row is reopened and then expires", async () => {
    await listing(id("d16"), "demand", id("buyer2"), {
      intent: "request", makes: ["Kia"], models: ["Niro"], formats: ["Packs"], needed_by: "2026-12-01",
    });
    await pg.queryPg(`update crm_bulk_listings set status = 'closed', closed_reason = 'bought_from_us' where id = $1`,
      [id("d16")]);
    expect(await lines("demand_id = $1", [id("d16")])).toMatchObject([{ kind: "bought" }]);

    await pg.queryPg(`update crm_bulk_listings set status = 'open', closed_reason = null where id = $1`, [id("d16")]);
    expect(await lines("demand_id = $1", [id("d16")])).toMatchObject([{ kind: "ask" }]);

    await pg.queryPg(`update crm_bulk_listings set status = 'closed', closed_reason = 'expired' where id = $1`,
      [id("d16")]);
    const rows = await lines("demand_id = $1", [id("d16")]);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ kind: "ask", expires_on: await in18Months() });
  });

  it("keeps a NULL expiry NULL when a Said line merges into an existing mastered line", async () => {
    const spec = { intent: "request", formats: ["Packs"], chemistries: ["LFP"] };
    await pg.queryPg(`insert into crm_companies (id, name) values ($1, $1)`, [id("buyer17")]);
    await listing(id("d17"), "demand", id("buyer17"), spec);
    await pg.queryPg(`update crm_bulk_listings set status = 'closed', closed_reason = 'not_a_fit' where id = $1`, [id("d17")]);
    const [first] = await lines("demand_id = $1", [id("d17")]);
    expect(first).toMatchObject({ kind: "interest", ownership: "mastered" });
    expect(first.expires_on).not.toBeNull();
    await pg.queryPg(`update buyer_interest set expires_on = null where demand_id = $1`, [id("d17")]);

    await listing(id("d18"), "demand", id("buyer17"), spec);
    await pg.queryPg(`update crm_bulk_listings set status = 'closed', closed_reason = 'offer_reply' where id = $1`, [id("d18")]);
    const merged = await lines("company_id = $1 and kind = 'interest'", [id("buyer17")]);
    expect(merged).toHaveLength(1);
    expect(merged[0].expires_on).toBeNull();
  });

  it("never breaks the parent write when the sync fails, and logs the failure", async () => {
    // A table rename makes the sync fail exactly as a broken migration or bad data would.
    await pg.queryPg(`alter table buyer_interest rename to buyer_interest_paused_${run}`);
    try {
      const written = await listing(id("d10"), "demand", id("buyer1"), { intent: "request", formats: ["Packs"], chemistries: ["LFP"] });
      expect(written).toHaveLength(1);
      const [row] = await pg.queryPg<{ id: string }>(`select id from crm_bulk_listings where id = $1`, [id("d10")]);
      expect(row.id).toBe(id("d10"));
      const [error] = await pg.queryPg<{ source_table: string; message: string }>(
        `select source_table, message from buyer_interest_sync_errors where source_id = $1`, [id("d10")]);
      expect(error.source_table).toBe("crm_bulk_listings");
      expect(error.message).toMatch(/buyer_interest/);
    } finally {
      await pg.queryPg(`alter table buyer_interest_paused_${run} rename to buyer_interest`);
    }
  });

  describe("a listing's facts change under its offers", () => {
    const setField = (lid: string, key: string, value: string) =>
      pg.queryPg(
        `insert into crm_bulk_listing_fields (bulk_listing_id, field_key, value, status, visibility)
         values ($1, $2, $3, 'confirmed', 'teaser')
         on conflict (bulk_listing_id, field_key) do update set value = excluded.value`, [lid, key, value]);

    it("moves the bought and declined lines when a mapped model or capacity field changes", async () => {
      await listing(id("lf1"), "supply", null, {});
      await pg.queryPg(`insert into crm_bulk_listing_fields (bulk_listing_id, field_key, value, status, visibility)
        values ($1, 'make', 'Kia', 'confirmed', 'teaser'), ($1, 'model', 'Niro', 'confirmed', 'teaser')`, [id("lf1")]);
      await pg.queryPg(
        `insert into crm_bulk_offers (id, bulk_listing_id, role, company_id, stage)
         values ($1, $3, 'counterparty', $4, 'paid'), ($2, $3, 'counterparty', $5, 'declined')`,
        [id("lfo1"), id("lfo2"), id("lf1"), id("buyer1"), id("buyer2")]);
      const keys = async () => (await lines("offer_id = any($1)", [[id("lfo1"), id("lfo2")]])).map((row) => `${row.kind}:${row.product_key}`).toSorted();
      expect(await keys()).toEqual(["bought:model:kia-niro", "declined:model:kia-niro"]);

      await setField(id("lf1"), "capacity_kwh", "64");  // insert
      expect(await keys()).toEqual(["bought:model:kia-niro-64kwh", "declined:model:kia-niro-64kwh"]);

      await setField(id("lf1"), "model", "EV6");  // update
      await setField(id("lf1"), "capacity_kwh", "77.4");
      expect(await keys()).toEqual(["bought:model:kia-ev6-77.4kwh", "declined:model:kia-ev6-77.4kwh"]);

      await pg.queryPg(`delete from crm_bulk_listing_fields where bulk_listing_id = $1 and field_key in ('model', 'capacity_kwh')`, [id("lf1")]);  // delete
      expect(await keys()).toEqual(["bought:broad:kia-any-batteries", "declined:broad:kia-any-batteries"]);
    });

    it("follows an edit of the supply listing's own spec and ignores an unrelated field", async () => {
      await listing(id("lf2"), "supply", null, { makes: ["Audi"], chemistries: ["NMC"], formats: ["Packs"] });
      await pg.queryPg(`insert into crm_bulk_offers (id, bulk_listing_id, role, company_id, stage) values ($1, $2, 'counterparty', $3, 'paid')`,
        [id("lfo3"), id("lf2"), id("buyer1")]);
      expect((await lines("offer_id = $1", [id("lfo3")])).map((row) => row.product_key)).toEqual(["broad:audi-nmc-packs"]);
      await pg.queryPg(`update crm_bulk_listings set spec = jsonb_set(spec, '{chemistries}', '["LFP"]') where id = $1`, [id("lf2")]);
      expect((await lines("offer_id = $1", [id("lfo3")])).map((row) => row.product_key)).toEqual(["broad:audi-lfp-packs"]);
      const before = (await lines("offer_id = $1", [id("lfo3")]))[0];
      await setField(id("lf2"), "location", "Hamburg");
      expect(await lines("offer_id = $1", [id("lfo3")])).toEqual([before]);
    });

    it("resyncs a demand listing's own lines when one of its fields changes", async () => {
      await listing(id("lf3"), "demand", id("buyer3"), { intent: "request", makes: ["Audi"], formats: ["Packs"], volume: 5, volume_unit: "packs" });
      await pg.queryPg(`update buyer_interest set quantity = 99 where demand_id = $1`, [id("lf3")]);  // drift a field write must repair
      await setField(id("lf3"), "model", "Q4");
      expect((await lines("demand_id = $1", [id("lf3")]))[0].quantity).toBe(5);
    });
  });

  describe("a supply listing with no mapped product fields", () => {
    it("derives the bought line from its title, energy_kwh and trade_kind (the live Audi shape)", async () => {
      await pg.queryPg(
        `insert into crm_bulk_listings (id, kind, party, summary, status, observed_on, quantity, spec, context)
         values ($1, 'supply', 'Unknown seller', '2024 Audi MEB 82 kWh pack (12 x 8s modules), sold to Silent Classics.', 'open',
           '2026-06-16', '1 pack',
           '{"basis": "stated", "energy_kwh": 82, "trade_kind": "packs", "module_series": "8s", "quantity_unit": "packs", "observed_quantity": 1}'::jsonb,
           '{"listing_title": "2024 Audi MEB 82 kWh pack"}'::jsonb)`, [id("audi")]);
      await pg.queryPg(
        `insert into crm_bulk_offers (id, bulk_listing_id, role, company_id, stage, terms)
         values ($1, $2, 'counterparty', $3, 'paid', '{"kwh": 82, "amount": 2950, "currency": "GBP", "delivered": true}'::jsonb)`,
        [id("audio"), id("audi"), id("buyer4")]);
      const rows = await lines("offer_id = $1", [id("audio")]);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        kind: "bought", make: "Audi", format: "pack", product_key: "broad:audi-any-packs", price: 2950, price_currency: "GBP",
      });
      const [facts] = await pg.queryPg<{ kwh_min: number; kwh_max: number }>(
        `select kwh_min::float8, kwh_max::float8 from buyer_interest where offer_id = $1`, [id("audio")]);
      expect(facts).toEqual({ kwh_min: 82, kwh_max: 82 });
      expect(await pg.queryPg(`select 1 from buyer_interest_sync_errors where source_id = $1`, [id("audio")])).toEqual([]);
    });

    it("never reads a lot's total energy as one pack's capacity", async () => {
      await pg.queryPg(
        `insert into crm_bulk_listings (id, kind, party, summary, status, observed_on, quantity, spec, context)
         values ($1, 'supply', 'Seller', 'Stellantis LFP batch: 24 packs', 'open', '2026-04-08', '24 packs + 42 modules',
           '{"energy_kwh": 2085.4, "trade_kind": "packs", "observed_quantity": 24}'::jsonb,
           '{"listing_title": "Stellantis Serbia LFP: 24 packs and 42 modules, as is"}'::jsonb)`, [id("lot")]);
      await pg.queryPg(`insert into crm_bulk_offers (id, bulk_listing_id, role, company_id, stage) values ($1, $2, 'counterparty', $3, 'paid')`,
        [id("loto"), id("lot"), id("buyer4")]);
      const [row] = await lines("offer_id = $1", [id("loto")]);
      expect(row).toMatchObject({ product_key: "broad:stellantis-any-packs", make: "Stellantis", format: "pack" });
      const [kwh] = await pg.queryPg<{ kwh_min: number | null }>(`select kwh_min::float8 from buyer_interest where offer_id = $1`, [id("loto")]);
      expect(kwh.kwh_min).toBeNull();
    });

    it("lets a mapped field or a stated make win over the title", async () => {
      await pg.queryPg(
        `insert into crm_bulk_listings (id, kind, party, summary, status, observed_on, spec, context)
         values ($1, 'supply', 'Seller', 'Audi pack for Kia', 'open', '2026-06-16',
           '{"energy_kwh": 64, "trade_kind": "packs", "observed_quantity": 1, "makes": ["Kia"], "model": "Niro"}'::jsonb, '{"listing_title": "Audi pack"}'::jsonb)`, [id("title2")]);
      await pg.queryPg(`insert into crm_bulk_offers (id, bulk_listing_id, role, company_id, stage) values ($1, $2, 'counterparty', $3, 'paid')`,
        [id("title2o"), id("title2"), id("buyer4")]);
      expect((await lines("offer_id = $1", [id("title2o")])).map((row) => row.product_key)).toEqual(["model:kia-niro-64kwh"]);
    });

    it("still records a listing whose title names no make and states nothing else", async () => {
      await pg.queryPg(
        `insert into crm_bulk_listings (id, kind, party, summary, status, observed_on, spec, context)
         values ($1, 'supply', 'Seller', 'Mixed lot, see photos', 'open', '2026-06-16', '{}'::jsonb, '{"listing_title": "Mixed lot"}'::jsonb)`, [id("title3")]);
      await pg.queryPg(`insert into crm_bulk_offers (id, bulk_listing_id, role, company_id, stage) values ($1, $2, 'counterparty', $3, 'paid')`,
        [id("title3o"), id("title3"), id("buyer4")]);
      expect(await lines("offer_id = $1", [id("title3o")])).toEqual([]);
      expect(await pg.queryPg(`select operation from buyer_interest_sync_errors where source_id = $1`, [id("title3o")]))
        .toEqual([{ operation: "no_product_facts" }]);
    });

    it("takes the make that appears first in the title, and knows Mini", async () => {
      const make = async (title: string) =>
        (await pg.queryPg<{ make: string }>(`select buyer_interest_title_make($1) as make`, [title]))[0].make;
      expect(await make("Audi / VW lot")).toBe("Audi");
      expect(await make("VW / Audi lot")).toBe("Volkswagen");
      expect(await make("Mini Cooper SE pack")).toBe("Mini");
      expect(await make("BMW Mini lot")).toBe("BMW");
      expect(await make("Mixed lot")).toBeNull();
    });
  });

  describe("an OEM part code", () => {
    it("accepts spaced codes of up to five code-shaped tokens in either case and keeps prose out, like the TS builder", async () => {
      const cases: [string, string | null][] = [
        ["5QE 915 105 B", "5QE915105B"], ["5qe 915 105 b", "5QE915105B"], ["SU001-B5189", "SU001B5189"],
        ["37501-AO050", "37501A0050"], ["Tesla Model 3 pack", null], ["battery pack 2024", null], ["72 Ah cell", null],
        ["Onyx Strata H4-15", null], ["1 2 3 4 5 6", null], ["ID 4 77", null],
      ];
      for (const [text, expected] of cases) {
        const [row] = await pg.queryPg<{ part: string | null }>(`select buyer_interest_part($1) as part`, [text]);
        expect(row.part, text).toBe(expected);
        expect(partKey(text) || null, `TS ${text}`).toBe(expected);
      }
    });
  });

  describe("sync rules (migration 120)", () => {
    const stateOf = (spec: Record<string, unknown>) => ({ intent: "request", formats: ["Packs"], chemistries: ["NMC"], ...spec });

    it("keeps a closed broad request only as a Said line (not_a_fit, offer_reply), never as asked before", async () => {
      const results: Record<string, string[]> = {};
      for (const reason of ["no_longer_needed", "bought_elsewhere", "bought_from_us", "not_a_fit", "offer_reply", "expired"]) {
        const did = id(`rule_${reason}`);
        await listing(did, "demand", id("buyer4"), stateOf({ makes: [`Make${reason.replace(/_/g, "")}`] }), { status: "closed", reason });
        results[reason] = (await lines("demand_id = $1", [did])).map((row) => row.kind);
      }
      expect(results).toEqual({
        // A broad product (a make alone) is not kept as asked before; Said lines are unchanged.
        no_longer_needed: [], bought_elsewhere: [], bought_from_us: [], not_a_fit: ["interest"], offer_reply: ["interest"], expired: [],
      });
    });

    it("drops the ask's non-mastered line when the request closes without us, and re-sync keeps it gone", async () => {
      const did = id("rule_close");
      await listing(did, "demand", id("buyer4"), stateOf({ makes: ["Fiat"] }));
      expect((await lines("demand_id = $1", [did])).map((row) => row.kind)).toEqual(["ask"]);
      await pg.queryPg(`update crm_bulk_listings set status = 'closed', closed_reason = 'no_longer_needed' where id = $1`, [did]);
      await pg.queryPg(`select buyer_interest_sync_demand_row($1)`, [did]);
      expect(await lines("demand_id = $1", [did])).toEqual([]);
    });

    it("keys a model text that contains its part number as the part, never glued into a model key", async () => {
      const facts = { make: "Toyota", model: "Toyota Proace SU001B5189", format: "pack" };
      const [row] = await pg.queryPg<{ key: string; wide: string | null; keyed: string | null }>(
        `select buyer_interest_product_key($1::jsonb) as key, buyer_interest_model_wide_text('Toyota', 'Toyota Proace SU001B5189') as wide,
           buyer_interest_product_key($2::jsonb) as keyed`,
        [JSON.stringify(facts), JSON.stringify({ ...facts, model: "Toyota Proace SU001B5189 50 kWh", kwh: 50, part_numbers: ["37501-Q4052"] })]);
      expect(row.key).toBe("part:SU001B5189");
      expect(row.wide).toBe("Proace");
      expect(row.keyed).toBe("part:37501Q4052");
      // Same facts, same answers in the TypeScript builder.
      expect(productKeyFor({ make: "Toyota", model: "Toyota Proace SU001B5189", format: "pack" })).toBe("part:SU001B5189");
      expect(broaderKeysFor({ make: "Toyota", model: "Toyota Proace SU001B5189", format: "pack" })).toContain("model:toyota-proace");
      expect(productKeyFor({ make: "Toyota", model: "Proace SU001B5189", format: "pack", kwh: 50, partNumbers: ["37501-Q4052"] })).toBe("part:37501Q4052");
    });

    it("leaves ordinary model names and capacities alone, in SQL and TypeScript", async () => {
      const cases: [Record<string, unknown>, string][] = [
        [{ make: "Tesla", model: "Model 3", kwh: 60 }, "model:tesla-model3-60kwh"],
        [{ cell_maker: "Samsung SDI", model: "INR21700-50E", format: "cell" }, "cell:samsung-sdi-inr21700-50e"],
        [{ make: "Mercedes", model: "EQS450" }, "model:mercedes-benz-eqs450"],
      ];
      for (const [facts, expected] of cases) {
        const [row] = await pg.queryPg<{ key: string }>(`select buyer_interest_product_key($1::jsonb) as key`, [JSON.stringify(facts)]);
        expect(row.key).toBe(expected);
        expect(productKeyFor({ ...facts, cellMaker: facts.cell_maker as string | undefined, partNumbers: undefined })).toBe(expected);
      }
    });

    it("writes the part key for an offer whose listing model carries the part number (the live Proace shape)", async () => {
      const lid = id("rule_proace");
      await listing(lid, "supply", null, { trade_kind: "packs" }, { context: { listing_title: "40x Toyota Proace 50kWh Packs" } });
      await pg.queryPg(`insert into crm_bulk_listing_fields (bulk_listing_id, field_key, value, status, visibility)
        values ($1, 'model', 'Toyota Proace SU001B5189', 'unverified', 'teaser'), ($1, 'make', 'Toyota', 'unverified', 'teaser')`,
        [lid]);
      await pg.queryPg(`insert into crm_bulk_offers (id, bulk_listing_id, role, company_id, name, stage) values ($1, $2, 'counterparty', $3, 'Offer Buyer', 'paid')`,
        [id("rule_off"), lid, id("buyer4")]);
      expect((await lines("offer_id = $1", [id("rule_off")])).map((row) => row.product_key)).toEqual(["part:SU001B5189"]);
    });

    it("never writes a suppressed line, from a request or from an offer, and writes the rest", async () => {
      const did = id("rule_supp");
      const offerId = id("rule_supp_off");
      await pg.queryPg(`insert into buyer_interest_suppressed (company_id, kind, product_key, source_ref, reason)
        values ($1, 'ask', 'broad:lfp-packs', $2, 'removed in cleanup test'), ($1, 'bought', 'broad:lfp-packs', $3, 'removed in cleanup test')`,
        [id("buyer4"), `crm:${did}`, `crm:${offerId}`]);
      await listing(did, "demand", id("buyer4"), stateOf({ chemistries: ["LFP"] }));
      expect(await lines("demand_id = $1", [did])).toEqual([]);
      // The same product for another company, and another kind of the same company, are not suppressed.
      const other = id("rule_supp2");
      await listing(other, "demand", id("buyer3"), stateOf({ chemistries: ["LFP"] }));
      expect((await lines("demand_id = $1", [other])).map((row) => row.kind)).toEqual(["ask"]);
      await pg.queryPg(`update crm_bulk_listings set status = 'closed', closed_reason = 'bought_from_us' where id = $1`, [did]);
      // The bought key was removed from the offer's source only: the request's own bought line is a different source.
      expect(await lines("demand_id = $1", [did])).toEqual([]);  // broad: not kept once filled
      await pg.queryPg(`update crm_bulk_listings set status = 'closed', closed_reason = 'not_a_fit' where id = $1`, [did]);
      expect((await lines("demand_id = $1", [did])).map((row) => row.kind)).toEqual(["interest"]);

      const lid = id("rule_supp_sup");
      await listing(lid, "supply", null, { chemistries: ["LFP"], formats: ["Packs"] });
      await pg.queryPg(`insert into crm_bulk_offers (id, bulk_listing_id, role, company_id, name, stage) values ($1, $2, 'counterparty', $3, 'Offer Buyer', 'paid')`,
        [offerId, lid, id("buyer4")]);
      expect(await lines("offer_id = $1", [offerId])).toEqual([]);
      await pg.queryPg(`update crm_bulk_offers set stage = 'declined' where id = $1`, [id("rule_supp_off")]);
      expect((await lines("offer_id = $1", [id("rule_supp_off")])).map((row) => row.kind)).toEqual(["declined"]);
    });
  });

  describe("model lines and chemistry pairing (migration 121)", () => {
    const keysOf = async (did: string) => (await lines("demand_id = $1", [did])).map((row) => row.product_key);

    it("turns a list request into one line per named model, keyed by the canonical slug", async () => {
      const did = id("m121_list");
      await listing(did, "demand", id("buyer1"), { intent: "request", makes: ["Kia", "Hyundai"], formats: ["Packs"], models: ["e-Niro", "Kona Electric"] });
      expect(await keysOf(did)).toEqual(["model:hyundai-kona", "model:kia-niro"]);
    });

    it("does not cross several makes with several chemistries, and keeps one make with one chemistry paired", async () => {
      const multi = id("m121_multi");
      await listing(multi, "demand", id("buyer2"), { intent: "request", makes: ["Toyota", "Stellantis"], chemistries: ["NMC", "LFP"], formats: ["Packs"] });
      const rows = await lines("demand_id = $1", [multi]);
      expect(rows.map((row) => row.product_key)).toEqual(["broad:stellantis-any-packs", "broad:toyota-any-packs"]);
      expect(rows.every((row) => row.chemistry === null)).toBe(true);
      const single = id("m121_single");
      await listing(single, "demand", id("buyer2"), { intent: "request", makes: ["Toyota"], chemistries: ["NMC"], formats: ["Packs"] });
      expect(await keysOf(single)).toEqual(["broad:toyota-nmc-packs"]);
    });

    it("blocks a suppressed key only for its own source: a new request from another source writes its line", async () => {
      const first = id("m124_src1");
      const second = id("m124_src2");
      const company = id("buyer3");
      await listing(first, "demand", company, { intent: "request", makes: ["Kia"], formats: ["Packs"], models: ["e-Niro"] });
      const [row] = await lines("demand_id = $1 and kind = 'ask'", [first]);
      await pg.queryPg(`insert into buyer_interest_suppressed (company_id, kind, product_key, source_ref, reason) values ($1, 'ask', $2, $3, 'test')`,
        [company, row.product_key, `crm:${first}`]);
      await pg.queryPg(`delete from buyer_interest where demand_id = $1`, [first]);
      await pg.queryPg(`select buyer_interest_sync_demand_row($1)`, [first]);
      expect(await keysOf(first)).toEqual([]);
      await listing(second, "demand", company, { intent: "request", makes: ["Kia"], formats: ["Packs"], models: ["e-Niro"] });
      expect(await keysOf(second)).toEqual([row.product_key]);
      // A suppressed row with no source blocks every source.
      await pg.queryPg(`update buyer_interest_suppressed set source_ref = null where company_id = $1 and product_key = $2`, [company, row.product_key]);
      await pg.queryPg(`delete from buyer_interest where demand_id = $1`, [second]);
      await pg.queryPg(`select buyer_interest_sync_demand_row($1)`, [second]);
      expect(await keysOf(second)).toEqual([]);
      await pg.queryPg(`delete from buyer_interest_suppressed where company_id = $1 and product_key = $2`, [company, row.product_key]);
    });

    it("does not re-create a suppressed model line on re-sync", async () => {
      const did = id("m121_supp");
      await listing(did, "demand", id("buyer3"), { intent: "request", makes: ["Kia"], formats: ["Packs"], models: ["e-Niro"] });
      const [row] = await lines("demand_id = $1 and kind = 'ask'", [did]);
      expect(row.product_key).toBe("model:kia-niro");
      await pg.queryPg(`insert into buyer_interest_suppressed (company_id, kind, product_key, source_ref, reason) values ($1, 'ask', $2, $3, 'test')`,
        [id("buyer3"), row.product_key, `crm:${did}`]);
      await pg.queryPg(`delete from buyer_interest where demand_id = $1`, [did]);
      await pg.queryPg(`select buyer_interest_sync_demand_row($1)`, [did]);
      expect(await keysOf(did)).toEqual([]);
    });

    it("keeps a model line per model, as asked before, when a list request closes as no_longer_needed", async () => {
      const did = id("m121_closed");
      await listing(did, "demand", id("buyer4"), { intent: "request", makes: ["Kia"], formats: ["Packs"], models: ["e-Niro", "Soul"] },
        { status: "closed", reason: "no_longer_needed" });
      const until = await in18Months();
      expect(await keysOf(did)).toEqual(["model:kia-niro", "model:kia-soul"]);
      expect((await lines("demand_id = $1", [did])).every((row) => row.kind === "ask" && row.expires_on === until)).toBe(true);
    });

    it("keeps an asked-before line per model when a list request closes as not_a_fit (was a Said line, 117)", async () => {
      const did = id("m121_said");
      await listing(did, "demand", id("buyer4"), { intent: "request", makes: ["Kia"], formats: ["Packs"], models: ["e-Niro", "Soul"] },
        { status: "closed", reason: "not_a_fit", observedOn: "2026-11-01" });
      const rows = await lines("demand_id = $1", [did]);
      expect(rows.map((row) => `${row.kind}/${row.ownership}/${row.product_key}`)).toEqual(
        ["ask/synced/model:kia-niro", "ask/synced/model:kia-soul"]);
      const until = await in18Months();
      expect(rows.every((row) => row.expires_on === until)).toBe(true);
    });

    it("pairs each model with its own kWh in one text", async () => {
      const did = id("m121_kwh_pair");
      await listing(did, "demand", id("buyer1"), { intent: "request", formats: ["Packs"], models: ["Renault Zoe 22 kWh, Nissan Leaf 40 kWh"] });
      expect(await keysOf(did)).toEqual(["model:nissan-leaf-40kwh", "model:renault-zoe-22kwh"]);
    });

    it("reads every value of an 'or' list and of a slash list of kWh", async () => {
      const or = id("m121_kwh_or");
      await listing(or, "demand", id("buyer1"), { intent: "request", formats: ["Packs"], models: ["Renault Zoe 22 or 41 kWh"] });
      expect(await keysOf(or)).toEqual(["model:renault-zoe-22kwh", "model:renault-zoe-41kwh"]);
      const slash = id("m121_kwh_slash");
      await listing(slash, "demand", id("buyer1"), { intent: "request", formats: ["Packs"], model: "Renault Zoe 22/41/52kWh" });
      expect(await keysOf(slash)).toEqual(["model:renault-zoe-22kwh", "model:renault-zoe-41kwh", "model:renault-zoe-52kwh"]);
    });

    it("gives a shared kWh to a model list that states it once", async () => {
      const [shared] = await pg.queryPg<{ keys: string[] }>(
        `select array_agg(k order by k) as keys from buyer_interest_fact_sets($1::jsonb, '{}', '{}', 12, null, true) fs,
           unnest(fs.facts) f, buyer_interest_product_key(f) k`,
        [JSON.stringify({ makes: ["Hyundai", "Kia"], models: ["Kona, Niro 39 kWh"], formats: ["Packs"] })]);
      expect(shared.keys).toEqual(["model:hyundai-kona-39.2kwh", "model:kia-niro-39.2kwh"]);
    });

    it("gives the make a request names without a model its own line, and never the list text as a model", async () => {
      const did = id("m121_uncovered");
      await listing(did, "demand", id("buyer1"), { intent: "request", makes: ["Hyundai", "Toyota"], model: "Kona, Niro", formats: ["Packs"] });
      const rows = await lines("demand_id = $1", [did]);
      expect(rows.map((row) => row.product_key)).toEqual(["broad:toyota-any-packs", "model:hyundai-kona"]);
      const toyota = rows.find((row) => row.product_key === "broad:toyota-any-packs");
      expect(toyota?.model).toBeNull();
      const [raw] = await pg.queryPg<{ raw_product: string | null }>(
        `select raw_product from buyer_interest where demand_id = $1 and product_key = 'broad:toyota-any-packs'`, [did]);
      expect(raw.raw_product).toBeNull();
    });

    it("writes no make-level line for 'VW Group' when VW models are named", async () => {
      const did = id("m121_vwgroup");
      await listing(did, "demand", id("buyer1"), { intent: "request", makes: ["VW Group"], models: ["ID.3", "Golf"], formats: ["Packs"] });
      expect(await keysOf(did)).toEqual(["model:volkswagen-golf", "model:volkswagen-id3"]);
    });

    it("records a request that states more lines than the cap, and keeps the first 60", async () => {
      const did = id("m121_cap");
      const values = Array.from({ length: 22 }, (_, i) => 20 + i).join("/");
      await listing(did, "demand", id("buyer1"), { intent: "request", model: `Renault Zoe ${values}kWh`, formats: ["Packs", "Modules", "Cells"] });
      expect((await lines("demand_id = $1", [did])).length).toBeGreaterThan(0);
      const errors = await pg.queryPg<{ message: string }>(
        `select message from buyer_interest_sync_errors where source_id = $1 and operation = 'truncated'`, [did]);
      expect(errors.map((row) => row.message)).toEqual(["kept 60 of 66 stated combinations"]);
    });
  });

  describe("product keys: SQL and TypeScript write the same key (migration 121)", () => {
    // [make, model, kwh]: every text goes through buyer_interest_product_key and productKeyFor.
    const texts: [string | undefined, string, number | undefined][] = [
      ["Kia", "e-Niro", undefined], ["Kia", "e-Niro 64 kWh", undefined], ["Kia", "Niro EV", 64], ["Hyundai", "Kona Electric", undefined],
      ["Hyundai", "Kona Electric", 64], ["VW", "Volkswagen Foo 40", 40], ["Mercedes", "Mercedes-Benz Foo 40", 40], ["Kia", "Kia Foo", 40], ["Nissan", "Leaf e+ 62kWh", 62], ["Nissan", "Leaf", 40], ["Renault", "Zoe R135", undefined],
      ["VW", "e-Golf", undefined], ["Volkswagen", "ID.3 Pro Performance", 58], ["VW", "Volkswagen ID.4", 77], ["Mercedes", "EQS 450+", undefined],
      ["Mercedes-Benz", "Mercedes EQC", 80], ["Vauxhall", "Corsa-e", undefined], ["Opel", "Corsa e", 50], ["PSA", "Peugeot e-208", undefined],
      ["Peugeot", "2008", undefined], ["Peugeot", "3008", 73], ["Toyota", "Unknown 2019", undefined], ["Citroën", "ë-C4", 50], ["Škoda", "Enyaq iV 80", undefined], ["Tesla", "Model 3 Long Range", 75],
      ["Tesla", "Model Y (2021) battery pack", undefined], ["BMW", "i3 120Ah", undefined], ["Fiat", "500e Standard", 24], ["Ford", "Mustang Mach-E AWD", undefined],
      ["Hyundai", "Ioniq 5 / Ioniq 6", 77], ["FPT Industrial", "eBS37", 36.9], ["Iveco", "eBS37", 37], ["Iveco FPT", "eBS69", 69], ["LG Chem", "E78", undefined],
      ["Stellantis", "500e", 23.8], ["Stellantis", "F1H300", 44], ["PSA", "208", 50], ["Kia", "Niro", 64], ["Kia", "Niro", 39], ["Hyundai", "Kona", 64], ["Tesla", "Model 3", 57],
      ["Tesla", "Model 3", 80], ["Tesla", "Model 3", 70], ["Hyundai", "Ioniq 5", 77], ["Nissan", "Leaf", 41.9], ["Renault", "Zoe", 41], ["FPT", "Foo", 50.04], ["Toyota", "Unknown Thing 9", undefined], ["Kia", "Soul EV 2019", 64], ["Mini", "Mini Cooper SE", 32],
    ];

    it("gives identical keys for every text", async () => {
      const mismatches: string[] = [];
      for (const [make, model, kwh] of texts) {
        const [row] = await pg.queryPg<{ key: string }>(`select buyer_interest_product_key($1::jsonb) as key`,
          [JSON.stringify({ make, model, ...(kwh === undefined ? {} : { kwh }) })]);
        // The pack: family level is TypeScript-only (SQL stops at the model), so compare the first non-pack key.
        const ts = productKeysFor({ make, model, ...(kwh === undefined ? {} : { kwh }) }).find((entry) => entry.level !== "pack")?.key;
        if (row.key !== ts) {mismatches.push(`${make} | ${model} | ${kwh}: sql ${row.key} ts ${ts}`);}
      }
      expect(mismatches).toEqual([]);
    });
  });

  describe("cell makers and unmade model lists (migration 122)", () => {
    const keysOf = async (did: string) => (await lines("demand_id = $1", [did])).map((row) => row.product_key);

    it("keeps the cell maker on a cell request that names no make", async () => {
      const did = id("m122_maker");
      await listing(did, "demand", id("buyer1"), { intent: "request", formats: ["Cells"], cell_makers: ["Panasonic"], chemistries: ["NMC"] });
      expect(await keysOf(did)).toEqual(["broad:panasonic-nmc-cells"]);
      const mod = id("m122_maker_mod");
      await listing(mod, "demand", id("buyer1"), { intent: "request", formats: ["Modules"], cell_makers: ["CATL"] });
      expect(await keysOf(mod)).toEqual(["broad:catl-any-modules"]);
      const sk = id("m122_maker_sk");
      await listing(sk, "demand", id("buyer1"), { intent: "request", formats: ["Cells"], cell_makers: ["SK On"] });
      expect(await keysOf(sk)).toEqual(["broad:sk-on-any-cells"]);
    });

    it("writes one line per cell maker and format, and keeps a stated cell format", async () => {
      const did = id("m122_makers");
      await listing(did, "demand", id("buyer1"), { intent: "request", formats: ["Cells", "Modules"], cell_makers: ["CALB", "EVE"] });
      expect(await keysOf(did)).toEqual(["broad:calb-any-cells", "broad:calb-any-modules", "broad:eve-any-cells", "broad:eve-any-modules"]);
      const fmt = id("m122_makers_fmt");
      await listing(fmt, "demand", id("buyer1"), { intent: "request", formats: ["Cells"], cell_makers: ["Samsung SDI"], cell_formats: ["21700"] });
      expect(await keysOf(fmt)).toEqual(["broad:samsung-sdi-21700-any-cells"]);
    });

    it("leaves a request that names a make on its make key", async () => {
      const did = id("m122_make_wins");
      await listing(did, "demand", id("buyer1"), { intent: "request", formats: ["Cells"], makes: ["Tesla"], cell_makers: ["Panasonic"] });
      expect(await keysOf(did)).toEqual(["broad:tesla-any-cells"]);
    });

    it("keeps the cell maker on an offer's line too", async () => {
      const [row] = await pg.queryPg<{ keys: string[] }>(
        `select array_agg(k order by k) as keys from buyer_interest_fact_sets($1::jsonb, '{}', '{}', 12) fs, unnest(fs.facts) f, buyer_interest_product_key(f) k`,
        [JSON.stringify({ formats: ["Cells"], cell_makers: ["Panasonic"] })]);
      expect(row.keys).toEqual(["broad:panasonic-any-cells"]);
    });

    it("resolves the make of each entry of a make-less model list", async () => {
      const did = id("m122_models");
      await listing(did, "demand", id("buyer1"), { intent: "request", formats: ["Packs"], chemistries: ["LFP", "NMC"],
        models: ["2008", "Berlingo", "MG4", "Model 3", "Rifter", "Zoe"] });
      const rows = await lines("demand_id = $1", [did]);
      expect(rows.map((row) => `${row.make}/${row.model}`).toSorted()).toEqual([
        "Citroen/Berlingo", "MG/4", "Peugeot/2008", "Peugeot/Rifter", "Renault/Zoe", "Tesla/Model 3"]);
      expect(rows.map((row) => row.product_key).toSorted()).toEqual([
        "model:citroen-berlingo", "model:mg-mg4", "model:peugeot-2008", "model:peugeot-rifter", "model:renault-zoe", "model:tesla-model3"]);
    });

    it("carries a capacity stated for one format on that format's line", async () => {
      const did = id("m122_fmtkwh");
      await listing(did, "demand", id("buyer1"), { intent: "request", formats: ["Packs", "Modules", "Cells"], chemistries: ["LFP"],
        product_family: "LFP prismatic 100Ah cells / 50kWh packs" });
      const rows = await pg.queryPg<{ product_key: string; kwh_min: string | null; kwh_max: string | null }>(
        `select product_key, kwh_min, kwh_max from buyer_interest where demand_id = $1 order by product_key`, [did]);
      expect(rows.map((row) => [row.product_key, row.kwh_min === null ? null : Number(row.kwh_min)])).toEqual([
        ["broad:lfp-modules", null], ["broad:lfp-packs", 50], ["broad:prismatic-lfp-cells", null]]);
    });

    it("gives SQL and TypeScript the same key for a cell maker", async () => {
      const mismatches: string[] = [];
      for (const facts of [
        { format: "Cells", cell_maker: "Panasonic" }, { format: "Modules", cell_maker: "CATL", chemistry: "LFP" },
        { format: "Cells", cell_maker: "SK On", cell_format: "21700" }, { format: "Cells", cell_maker: "Samsung SDI", model: "50E" },
        { format: "Packs", make: "Tesla", cell_maker: "Panasonic" }, { cell_maker: "CALB" },
      ]) {
        const [row] = await pg.queryPg<{ key: string }>(`select buyer_interest_product_key($1::jsonb) as key`, [JSON.stringify(facts)]);
        const ts = productKeyFor({ format: facts.format, make: facts.make, model: facts.model, chemistry: facts.chemistry, cellMaker: facts.cell_maker, cellFormat: facts.cell_format });
        if (row.key !== ts) {mismatches.push(`${JSON.stringify(facts)}: sql ${row.key} ts ${ts}`);}
      }
      expect(mismatches).toEqual([]);
    });
  });

  describe("facts only the request text states (migration 125)", () => {
    const keysOf = async (did: string) => (await lines("demand_id = $1", [did])).map((row) => row.product_key);
    const withSummary = (did: string, summary: string) =>
      pg.queryPg(`update crm_bulk_listings set summary = $2 where id = $1`, [did, summary]);

    it("keeps the pouch format and the Kokam cell maker a cells request states only in its text", async () => {
      const did = id("m125_kokam");
      await listing(did, "demand", id("buyer1"), { intent: "request", formats: ["Cells"], chemistries: ["NMC"],
        product_family: "Kokam KCL255103EN1 103Ah pouch cells" });
      expect(await keysOf(did)).toEqual(["broad:kokam-pouch-nmc-cells"]);
    });

    it("keeps the broad Want when the text says any (migration 131), with the stated example as an extra", async () => {
      const did = id("m131_any");
      await listing(did, "demand", id("buyer1"), { intent: "request", formats: ["Cells"], chemistries: ["NMC"],
        product_family: "Kokam KCL255103EN1 103Ah pouch cells; any NMC cells 43-110Ah" });
      expect([...(await keysOf(did))].sort()).toEqual(["broad:kokam-pouch-nmc-cells", "broad:nmc-cells"]);
      const open = id("m131_open");
      await listing(open, "demand", id("buyer1"), { intent: "request", formats: ["Cells"], chemistries: ["NMC"], product_family: "NMC cells" });
      await withSummary(open, "Wants Kokam pouch cells. 22 Nov: open to any NMC cells of 43-110Ah.");
      await pg.queryPg(`select buyer_interest_sync_demand_row($1)`, [open]);
      expect([...(await keysOf(open))].sort()).toEqual(["broad:kokam-pouch-nmc-cells", "broad:nmc-cells"]);
      const only = id("m131_only");
      await listing(only, "demand", id("buyer1"), { intent: "request", formats: ["Cells"], chemistries: ["NMC"], product_family: "Kokam 103Ah pouch cells" });
      await withSummary(only, "Wants Kokam pouch cells for a repair job");
      await pg.queryPg(`select buyer_interest_sync_demand_row($1)`, [only]);
      expect(await keysOf(only)).toEqual(["broad:kokam-pouch-nmc-cells"]);
    });

    it("writes the broad pack line next to the make and model lines when the text says any pack (migration 132)", async () => {
      const did = id("m132_colvert");
      await listing(did, "demand", id("buyer1"), { intent: "request", makes: ["Renault", "Tesla"], models: ["Renault Zoe Gen 2 52kWh"],
        formats: ["Packs"], chemistries: ["NMC", "LFP", "NCA"], kwh_min: 30, product_family: "Renault Zoe packs" });
      await withSummary(did, "NMC preferred (LFP/NCA also). Focus: Renault Zoe 52kWh; open to almost any pack from any brand");
      await pg.queryPg(`select buyer_interest_sync_demand_row($1)`, [did]);
      expect(await keysOf(did)).toEqual(["broad:any-packs", "broad:tesla-any-packs", "model:renault-zoe-52kwh"]);
      await pg.queryPg(`select buyer_interest_sync_demand_row($1)`, [did]);
      expect(await keysOf(did)).toEqual(["broad:any-packs", "broad:tesla-any-packs", "model:renault-zoe-52kwh"]);
      const one = id("m132_one");
      await listing(one, "demand", id("buyer1"), { intent: "request", makes: ["Tesla"], formats: ["Packs"], chemistries: ["LFP"], product_family: "Tesla LFP packs" });
      await withSummary(one, "Tesla packs; any pack with LFP chemistry is fine");
      await pg.queryPg(`select buyer_interest_sync_demand_row($1)`, [one]);
      expect(await keysOf(one)).toEqual(["broad:lfp-packs", "broad:tesla-lfp-packs"]);
      const pref = id("m132_pref");
      await listing(pref, "demand", id("buyer1"), { intent: "request", makes: ["Tesla"], formats: ["Packs"], chemistries: ["LFP"], product_family: "Tesla packs" });
      await withSummary(pref, "Tesla packs, LFP preferred; any pack considered");
      await pg.queryPg(`select buyer_interest_sync_demand_row($1)`, [pref]);
      expect((await keysOf(pref)).includes("broad:any-packs")).toBe(true);
      const narrow = id("m132_narrow");
      await listing(narrow, "demand", id("buyer1"), { intent: "request", makes: ["Tesla"], formats: ["Packs"], models: ["Model 3"], product_family: "Tesla Model 3 packs" });
      await withSummary(narrow, "Tesla Model 3 packs, any questions welcome");
      await pg.queryPg(`select buyer_interest_sync_demand_row($1)`, [narrow]);
      expect((await keysOf(narrow)).some((key) => key === "broad:any-packs")).toBe(false);
    });

    it("writes a line for a containerised BESS request whose spec states no product", async () => {
      const bare = id("m125_byd_bare");
      await listing(bare, "demand", id("buyer1"), { intent: "standing" }, { context: { listing_title: "BYD CS40HN 1.26MWh Container (exploratory)" } });
      await withSummary(bare, "BYD CS40HN 1.26 MWh containerised BESS as plug-and-play storage for East Africa camps");
      await pg.queryPg(`select buyer_interest_sync_demand_row($1)`, [bare]);
      expect(await keysOf(bare)).toEqual(["broad:byd-any-systems"]);
      const family = id("m125_byd_family");
      await listing(family, "demand", id("buyer2"), { intent: "standing", volume: 2, volume_unit: "systems", product_family: "BYD CS40HN 1.26MWh BESS container" });
      expect(await keysOf(family)).toEqual(["broad:byd-any-systems"]);
    });

    it("does not read a negated or excluded format as stated, and lets the spec win", async () => {
      const no = id("m125_negated");
      await listing(no, "demand", id("buyer1"), { intent: "request", formats: ["Cells"], cell_formats: ["Prismatic"], excludes: ["Pouch cells"],
        product_family: "Prismatic cells, no pouch cells" });
      expect(await keysOf(no)).toEqual(["broad:prismatic-any-cells"]);
      const text = id("m125_negated_text");
      await listing(text, "demand", id("buyer1"), { intent: "request", formats: ["Cells"], product_family: "Prismatic cells, no pouch cells" });
      expect(await keysOf(text)).toEqual(["broad:prismatic-any-cells"]);
      const all = id("m125_all_families");
      await listing(all, "demand", id("buyer1"), { intent: "request", formats: ["Cells"], product_family: "prismatic, cylindrical and pouch cells" });
      expect(await keysOf(all)).toEqual(["broad:any-cells"]);
    });

    it("leaves a request with a make or a stated product on its own facts", async () => {
      const did = id("m125_own");
      await listing(did, "demand", id("buyer1"), { intent: "request", formats: ["Packs"], chemistries: ["LFP"], product_family: "BYD containerised BESS" });
      expect(await keysOf(did)).toEqual(["broad:lfp-packs"]);
    });
  });

  describe("a supply listing that becomes a demand listing", () => {
    it("loses its offer-derived lines", async () => {
      await listing(id("flip"), "supply", null, { makes: ["Audi"], chemistries: ["NMC"], formats: ["Packs"] });
      await pg.queryPg(`insert into crm_bulk_offers (id, bulk_listing_id, role, company_id, stage) values ($1, $2, 'counterparty', $3, 'paid')`,
        [id("flipo"), id("flip"), id("buyer4")]);
      expect(await lines("offer_id = $1", [id("flipo")])).toHaveLength(1);
      await pg.queryPg(`update crm_bulk_listings set kind = 'demand', spec = spec || '{"intent": "request"}'::jsonb where id = $1`, [id("flip")]);
      expect(await lines("offer_id = $1", [id("flipo")])).toEqual([]);
    });
  });

  describe("two writers on one source", () => {
    type Client = import("pg").PoolClient;
    const sleep = (ms: number) => new Promise((resolve) => { setTimeout(resolve, ms); });
    const keysOf = async (demandId: string) => (await lines("demand_id = $1", [demandId])).map((row) => row.product_key);

    const settled = (promise: Promise<unknown>) => {
      const state = { done: false };
      void promise.then(() => { state.done = true; }, () => { state.done = true; });
      return state;
    };

    it("a backfill that starts after a live edit waits for it and writes the edit's facts", async () => {
      await listing(id("race1"), "demand", id("buyer1"), { intent: "request", formats: ["Packs"], chemistries: ["LFP"] });
      expect(await keysOf(id("race1"))).toEqual(["broad:lfp-packs"]);

      const writer: Client = await pg.pgPool.connect();
      const backfill: Client = await pg.pgPool.connect();
      try {
        await writer.query("begin");
        await writer.query(`update crm_bulk_listings set spec = jsonb_set(spec, '{chemistries}', '["NMC"]') where id = $1`, [id("race1")]);
        await backfill.query("begin");
        const sync = backfill.query(`select buyer_interest_sync_demand_row($1)`, [id("race1")]);
        const state = settled(sync);
        await sleep(300);
        expect(state.done).toBe(false);  // queued behind the writer's lock, not reading old facts
        await writer.query("commit");
        await sync;
        await backfill.query("commit");
      } finally {
        writer.release();
        backfill.release();
      }
      expect(await keysOf(id("race1"))).toEqual(["broad:nmc-packs"]);
    });

    it("a live edit that arrives while the backfill holds the source ends with the newest facts", async () => {
      await listing(id("race2"), "demand", id("buyer1"), { intent: "request", formats: ["Packs"], chemistries: ["LFP"] });

      const writer: Client = await pg.pgPool.connect();
      const backfill: Client = await pg.pgPool.connect();
      try {
        await backfill.query("begin");
        await backfill.query(`select buyer_interest_sync_demand_row($1)`, [id("race2")]);  // reads LFP and holds the lock
        const edit = writer.query(`update crm_bulk_listings set spec = jsonb_set(spec, '{chemistries}', '["NMC"]') where id = $1`, [id("race2")]);
        const state = settled(edit);
        await sleep(300);
        expect(state.done).toBe(false);  // the trigger queues behind the backfill's lock
        await backfill.query("commit");
        await edit;
      } finally {
        writer.release();
        backfill.release();
      }
      expect(await keysOf(id("race2"))).toEqual(["broad:nmc-packs"]);
    });

    it("two offers on one buyer synced from separate transactions do not deadlock", async () => {
      await listing(id("race3"), "supply", null, { makes: ["Audi"], chemistries: ["NMC"], formats: ["Packs"] });
      await pg.queryPg(`insert into crm_bulk_offers (id, bulk_listing_id, role, company_id, stage) values ($1, $2, 'counterparty', $3, 'paid'), ($4, $2, 'counterparty', $5, 'paid')`,
        [id("race3a"), id("race3"), id("buyer1"), id("race3b"), id("buyer2")]);
      const a: Client = await pg.pgPool.connect();
      const b: Client = await pg.pgPool.connect();
      try {
        await a.query("begin");
        await b.query("begin");
        await a.query(`select buyer_interest_sync_offer_row($1)`, [id("race3a")]);
        await b.query(`select buyer_interest_sync_offer_row($1)`, [id("race3b")]);
        await a.query(`select buyer_interest_sync_offer_row($1)`, [id("race3a")]);
        await Promise.all([a.query("commit"), b.query("commit")]);
      } finally {
        a.release();
        b.release();
      }
      const rows = await lines("offer_id = any($1)", [[id("race3a"), id("race3b")]]);
      expect(rows.map((row) => row.kind)).toEqual(["bought", "bought"]);
    });
  });

  describe("history and standing demand (migration 145)", () => {
    const exact = (spec: Record<string, unknown> = {}) => ({ intent: "request", makes: ["Kia"], models: ["Niro"], formats: ["Packs"], ...spec });

    it("writes an open standing line as kind standing, and a Repeat line the same", async () => {
      const a = id("h_stand");
      await listing(a, "demand", id("buyer1"), exact({ intent: "standing" }));
      expect(await lines("demand_id = $1", [a])).toMatchObject([{ kind: "standing", ownership: "mastered", expires_on: null }]);
      const b = id("h_repeat");
      await listing(b, "demand", id("buyer2"), exact());
      expect((await lines("demand_id = $1", [b])).map((row) => row.kind)).toEqual(["ask"]);
      await pg.queryPg(`update crm_bulk_listings set repeat = true, repeat_quote = 'every month' where id = $1`, [b]);
      expect((await lines("demand_id = $1", [b])).map((row) => row.kind)).toEqual(["standing"]);
    });

    it("moves last_seen with the buyer's last confirmation, not with a later edit", async () => {
      const a = id("h_conf");
      await listing(a, "demand", id("buyer3"), exact({ intent: "standing" }), { observedOn: "2026-06-01" });
      await pg.queryPg(`update crm_bulk_listings set last_confirmed_on = '2026-11-20' where id = $1`, [a]);
      expect((await lines("demand_id = $1", [a]))[0].last_seen).toBe("2026-11-20");
    });

    it("keeps the close date through a later edit, so the 18 months run from the close", async () => {
      const a = id("h_date");
      await listing(a, "demand", id("buyer1"), exact());
      await pg.queryPg(`update crm_bulk_listings set status = 'closed', closed_reason = 'expired' where id = $1`, [a]);
      await pg.queryPg(`update crm_bulk_listing_activity set occurred_at = '2026-01-10' where bulk_listing_id = $1 and data->>'status' = 'closed'`, [a]);
      await pg.queryPg(`update buyer_interest set closed_on = '2026-01-10', expires_on = '2027-07-10' where demand_id = $1`, [a]);
      await pg.queryPg(`update crm_bulk_listings set summary = summary || ' edited' where id = $1`, [a]);
      expect(await lines("demand_id = $1", [a])).toMatchObject([{ kind: "ask", expires_on: "2027-07-10" }]);
    });

    it("does not write a line for a request closed more than 18 months ago", async () => {
      const a = id("h_old");
      await listing(a, "demand", id("buyer2"), exact());
      await pg.queryPg(`update crm_bulk_listings set status = 'closed', closed_reason = 'expired' where id = $1`, [a]);
      await pg.queryPg(`update crm_bulk_listing_activity set occurred_at = '2025-01-10' where bulk_listing_id = $1 and data->>'status' = 'closed'`, [a]);
      await pg.queryPg(`delete from buyer_interest where demand_id = $1`, [a]);
      await pg.queryPg(`select buyer_interest_sync_demand_row($1)`, [a]);
      expect(await lines("demand_id = $1", [a])).toEqual([]);
    });

    it("the nightly sweep deletes only closed demand history past its expiry", async () => {
      const closed = id("h_sweep");
      await listing(closed, "demand", id("buyer3"), exact());
      await pg.queryPg(`update crm_bulk_listings set status = 'closed', closed_reason = 'expired' where id = $1`, [closed]);
      const open = id("h_sweep_open");
      await listing(open, "demand", id("buyer3"), exact({ makes: ["Kia"], models: ["Soul"], needed_by: "2020-01-01" }));
      const far = (await pg.queryPg<{ d: string }>(`select (current_date + interval '19 months')::date::text as d`))[0].d;
      const [{ gone }] = await pg.queryPg<{ gone: number }>(`select buyer_interest_age_demand_lines($1::date) as gone`, [far]);
      expect(gone).toBeGreaterThanOrEqual(1);
      expect(await lines("demand_id = $1", [closed])).toEqual([]);
      // An open ask is never swept, even when its needed-by date has passed.
      expect((await lines("demand_id = $1", [open])).map((row) => row.kind)).toEqual(["ask"]);
    });

    it("never touches a decline when its request closes", async () => {
      const lid = id("h_dec_sup");
      await listing(lid, "supply", null, { makes: ["Kia"], models: ["Niro"], formats: ["Packs"] });
      const offerId = id("h_dec_off");
      await pg.queryPg(`insert into crm_bulk_offers (id, bulk_listing_id, role, company_id, name, stage, declined_reason)
        values ($1, $2, 'counterparty', $3, 'Decliner', 'declined', 'price too high')`, [offerId, lid, id("buyer4")]);
      const a = id("h_dec_demand");
      await listing(a, "demand", id("buyer4"), exact());
      await pg.queryPg(`update crm_bulk_listings set status = 'closed', closed_reason = 'no_longer_needed' where id = $1`, [a]);
      expect(await lines("offer_id = $1", [offerId])).toMatchObject([{ kind: "declined", decline_reason: "price too high" }]);
      expect(await lines("demand_id = $1", [a])).toMatchObject([{ kind: "ask" }]);
    });
  });

});
