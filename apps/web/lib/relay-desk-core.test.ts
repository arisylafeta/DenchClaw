import { describe, expect, it } from "vitest";
import { cappedSql, checkReadOnlySql, matchesQuery, readDeskArgs, rowsAnswer } from "./relay-desk-core";

describe("the read-only SQL guard", () => {
  it("takes one SELECT or WITH statement and drops a trailing semicolon", () => {
    expect(checkReadOnlySql("select id from crm_people limit 3;")).toEqual({ ok: true, sql: "select id from crm_people limit 3" });
    expect(checkReadOnlySql("  WITH x as (select 1) select * from x").ok).toBe(true);
  });
  it("refuses writes, DDL and more than one statement", () => {
    for (const sql of ["update crm_people set notes = ''", "delete from relay_item", "drop table x", "select 1; delete from relay_item", "insert into x values (1)",
      "with d as (delete from relay_item returning *) select * from d", "select * into scratch from crm_people", "explain analyze select 1", "set role postgres"]) {
      expect(checkReadOnlySql(sql).ok, sql).toBe(false);
    }
  });
  it("refuses secret tables and functions that reach outside the database", () => {
    expect(checkReadOnlySql("select password_hash from crm_users")).toEqual({ ok: false, why: "The table crm_users is private." });
    expect(checkReadOnlySql("select token_hash from CRM_SESSIONS").ok).toBe(false);
    expect(checkReadOnlySql("select pg_read_file('/etc/passwd')").ok).toBe(false);
    expect(checkReadOnlySql("select set_config('default_transaction_read_only','off',false)").ok).toBe(false);
    expect(checkReadOnlySql("select pg_sleep(60)").ok).toBe(false);
  });
  it("judges SQL, not words inside strings or comments", () => {
    expect(checkReadOnlySql("select * from mail_message where subject ilike '%update; delete%'").ok).toBe(true);
    expect(checkReadOnlySql("select 1 -- drop table x\n").ok).toBe(true);
    expect(checkReadOnlySql("select 1 /* ; */").ok).toBe(true);
    expect(checkReadOnlySql("select 'it''s ; fine'").ok).toBe(true);
    expect(checkReadOnlySql("select 1 /* unclosed").ok).toBe(false);
  });
  it("refuses empty and over-long input", () => {
    expect(checkReadOnlySql("").ok).toBe(false);
    expect(checkReadOnlySql(42).ok).toBe(false);
    expect(checkReadOnlySql(`select ${"1,".repeat(5000)}1`).ok).toBe(false);
  });
  it("caps rows one over the limit and says when it cut", () => {
    expect(cappedSql("select 1", 200)).toBe("select * from (\nselect 1\n) desk_query limit 201");
    const rows = Array.from({ length: 201 }, (_, i) => ({ i }));
    expect(rowsAnswer(rows).split("\n")[0]).toBe("200 rows (cut at 200; narrow the query)");
    expect(JSON.parse(rowsAnswer(rows).split("\n")[1])).toHaveLength(200);
    expect(rowsAnswer([{ a: 1 }]).startsWith("1 row\n")).toBe(true);
    expect(rowsAnswer([{ a: "x".repeat(100) }], 200, 50)).toContain("text cut at 50 characters");
  });
});

describe("the tools' arguments", () => {
  it("reads a reply, with defaults", () => {
    expect(readDeskArgs("relay_write_reply", { body: " Hi Ben " })).toEqual({ ok: true, args: { body: "Hi Ben", subject: undefined, reason: "Relay's reply" } });
    expect(readDeskArgs("relay_write_reply", { body: "" })).toEqual({ ok: false, why: "body can't be empty." });
    expect(readDeskArgs("relay_write_reply", { body: "x".repeat(8001) }).ok).toBe(false);
  });
  it("needs a version and something to change for an update, and real addresses", () => {
    expect(readDeskArgs("relay_update_draft", { draft_id: "d1", version: "v" })).toEqual({ ok: false, why: "Nothing to change: give body, subject, to, cc or bcc." });
    expect(readDeskArgs("relay_update_draft", { draft_id: "d1", body: "x" })).toEqual({ ok: false, why: "version is required." });
    expect(readDeskArgs("relay_update_draft", { draft_id: "d1", version: "v", cc: ["not-an-address"] })).toEqual({ ok: false, why: "\"not-an-address\" in cc isn't an email address." });
    const ok = readDeskArgs("relay_update_draft", { draft_id: "d1", version: "v", cc: "a@b.co, c@d.com" });
    expect(ok.ok && ok.args.cc).toEqual(["a@b.co", "c@d.com"]);
    expect(readDeskArgs("relay_update_draft", { draft_id: "d1", version: "v", to: [] })).toEqual({ ok: false, why: "to can't be empty." });
  });
  it("checks a linked email's side, send mode and time", () => {
    const base = { to: "roberto@parts.it", to_kind: "supplier", subject: "VIN", body: "Hi Roberto" };
    expect(readDeskArgs("relay_add_email", base)).toMatchObject({ ok: true, args: { send_mode: "with_reply", send_at: null, on_thread: false } });
    expect(readDeskArgs("relay_add_email", { ...base, to_kind: "friend" }).ok).toBe(false);
    expect(readDeskArgs("relay_add_email", { ...base, send_mode: "at" })).toEqual({ ok: false, why: "send_mode at needs send_at as an ISO time." });
    expect(readDeskArgs("relay_add_email", { ...base, send_mode: "unless_reply", send_at: "2026-11-24T09:00:00Z" })).toMatchObject({ ok: true, args: { send_at: "2026-11-24T09:00:00.000Z" } });
    expect(readDeskArgs("relay_add_email", { ...base, to: "nobody" }).ok).toBe(false);
    expect(readDeskArgs("relay_add_email", { ...base, subject: undefined }).ok).toBe(false);
    expect(readDeskArgs("relay_add_email", { ...base, subject: undefined, reply_on: "i2", draft_version: "v1" })).toMatchObject({ ok: true, args: { reply_on: "i2", draft_version: "v1", subject: "" } });
    expect(readDeskArgs("relay_add_email", { ...base, draft_version: "v1" }).ok).toBe(false);
    expect(readDeskArgs("relay_add_email", { ...base, reply_on: "i2", on_thread: true }).ok).toBe(false);
    expect(readDeskArgs("relay_threads", { person: "Ricki Mayhew" })).toEqual({ ok: true, args: { person: "Ricki Mayhew", about: "" } });
    expect(readDeskArgs("relay_threads", {}).ok).toBe(false);
  });
  it("clamps a listing search and checks an address", () => {
    expect(readDeskArgs("marketplace_listings", { query: "ID.3", limit: 500 })).toEqual({ ok: true, args: { query: "ID.3", limit: 25 } });
    expect(readDeskArgs("marketplace_listings", {})).toEqual({ ok: true, args: { query: "", limit: 10 } });
    expect(readDeskArgs("marketplace_account", { email: "Ben@SilentClassics.co.uk" })).toEqual({ ok: true, args: { email: "ben@silentclassics.co.uk" } });
    expect(readDeskArgs("marketplace_account", { email: "*@x.com" }).ok).toBe(false);
  });
  it("takes a non-object as no arguments", () => {
    expect(readDeskArgs("marketplace_listings", "nonsense")).toEqual({ ok: true, args: { query: "", limit: 10 } });
    expect(readDeskArgs("crm_query", null)).toEqual({ ok: false, why: "sql is required." });
  });
});

describe("marketplace search words", () => {
  it("needs every word, in any order", () => {
    expect(matchesQuery("VW ID.3 62 kWh pack 2020", "id.3 62")).toBe(true);
    expect(matchesQuery("VW ID.3 62 kWh pack 2020", "tesla")).toBe(false);
    expect(matchesQuery("anything", "")).toBe(true);
  });
});
