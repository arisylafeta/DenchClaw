import { describe, expect, it } from "vitest";
import { approvalProblems, MAX_CHAT_SEND, parseLondonTime, readToken, readTokenProblem, senderKeyOf, sendProblemWords, sendProblems } from "./relay-chat-act-core";

const same = (a: string, b: string) => a === b;

describe("ok (approve)", () => {
  const clean = { label: "The reply", wrong: [], gaps: [], hasRecipient: true };
  it("approves a clean draft", () => expect(approvalProblems([clean], false)).toEqual([]));
  it("never approves a gap or a missing recipient, even ok anyway", () => {
    const out = approvalProblems([{ ...clean, gaps: ["Alex's WhatsApp number"] }, { ...clean, label: "The email to rick@x.co.uk", hasRecipient: false }], true);
    expect(out.join(" ")).toMatch(/gap to fill: Alex's WhatsApp number.*has no recipient/);
  });
  it("refuses what is wrong unless Alex says ok anyway", () => {
    const wrong = { ...clean, wrong: ["Asks for a price he already gave"] };
    expect(approvalProblems([wrong], false)[0]).toMatch(/marked wrong: Asks for a price he already gave\. Fix it, or say "ok anyway"/);
    expect(approvalProblems([wrong], true)).toEqual([]);
  });
});

describe("send", () => {
  const ok = { label: "The reply", version: "v2", approved: "v2", wrongNow: [], override: null };
  it("sends an approved draft that hasn't changed", () => expect(sendProblems([ok], same)).toEqual([]));
  it("refuses unapproved, changed, and newly wrong drafts", () => {
    expect(sendProblems([{ ...ok, approved: null }], same)).toEqual(["The reply isn't approved."]);
    expect(sendProblems([{ ...ok, approved: "v1" }], same)).toEqual(["The reply changed since you approved it."]);
    expect(sendProblems([{ ...ok, wrongNow: ["Past date"] }], same)).toEqual(["The reply is marked wrong: Past date."]);
    expect(sendProblems([{ ...ok, wrongNow: ["Past date"], override: "ok anyway: he knows" }], same)).toEqual([]);
  });
  it("caps one send at 15 emails", () => expect(MAX_CHAT_SEND).toBe(15));
});

describe("times Alex gives", () => {
  it("reads London wall-clock times, dates and ISO times", () => {
    expect(parseLondonTime("2026-12-08 09:00")?.toISOString()).toBe("2026-12-08T09:00:00.000Z"); // GMT in December
    expect(parseLondonTime("2026-07-08 09:00")?.toISOString()).toBe("2026-07-08T08:00:00.000Z"); // BST
    expect(parseLondonTime("2026-12-10")?.toISOString()).toBe("2026-12-10T08:00:00.000Z");
    expect(parseLondonTime("2026-12-08T09:00:00Z")?.toISOString()).toBe("2026-12-08T09:00:00.000Z");
    expect(parseLondonTime("Tuesday")).toBeNull();
  });
});

describe("reading before writing", () => {
  const secret = "s".repeat(40);
  it("gives the same token for the same email as it stands, and a new one once a new email arrives", () => {
    const now = readToken(secret, "item-1", "2026-12-09T16:38:13Z");
    expect(readToken(secret, "item-1", "2026-12-09T16:38:13Z")).toBe(now);
    expect(readToken(secret, "item-1", "2026-12-09T17:20:40Z")).not.toBe(now);
    expect(readToken(secret, "item-2", "2026-12-09T16:38:13Z")).not.toBe(now);
    expect(readToken("t".repeat(40), "item-1", "2026-12-09T16:38:13Z")).not.toBe(now);
  });
  it("refuses a reply written without reading the email, or after it changed", () => {
    const now = readToken(secret, "item-1", "2026-12-09T16:38:13Z");
    expect(readTokenProblem("", now)).toMatch(/call relay_email/);
    expect(readTokenProblem(readToken(secret, "item-1", "2026-12-01T00:00:00Z"), now)).toMatch(/changed since you read it/);
    expect(readTokenProblem(now, now)).toBeNull();
  });
});

describe("who it's from", () => {
  it("reads supply@, buy@, a full address or a key", () => {
    expect(senderKeyOf("supply@")).toBe("supply");
    expect(senderKeyOf("buy@rebattery.io")).toBe("buy");
    expect(senderKeyOf(" Alex ")).toBe("alex");
    expect(senderKeyOf("sales@")).toBeNull();
  });
});

describe("send problems in plain words", () => {
  it("says what happened to Lubomír's reply on 10 Dec, and what to do", () => {
    expect(sendProblemWords("approval_identity_mismatch", { changed: ["display_name"] })).toBe(
      "the sender's details changed since this was written (display name): say \"refresh sender\" to accept the sender as it is now, then ok again");
    expect(sendProblemWords("they_replied_first")).toMatch(/wasn't needed: nothing to do/);
    expect(sendProblemWords("thread_has_reply")).toMatch(/they wrote again/);
    expect(sendProblemWords("brand_new_rule")).toBe("the mail check refused it (brand new rule)");
  });
});
