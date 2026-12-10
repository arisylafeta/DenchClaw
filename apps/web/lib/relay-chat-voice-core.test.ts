import { describe, expect, it } from "vitest";
import { CHAT_EMAIL_RULES, pickEdits, pickPortfolio, plainEmail, signOffFor, type EditPair } from "./relay-chat-voice-core";

const pair = (over: Partial<EditPair>): EditPair => ({ source: "Relay", to: "x@y.co", contact_type: null, draft: "d", sent: "s", sent_at: "2026-11-01T00:00:00Z", ...over });

describe("edit pairs", () => {
  it("puts his edits of drafts to this person first, then the same kind of contact, then the newest", () => {
    const pairs = [pair({ to: "a@x.co", sent_at: "2026-12-01T00:00:00Z" }), pair({ to: "rick@synetiq.co.uk", sent_at: "2026-11-01T00:00:00Z" }),
      pair({ to: "b@x.co", contact_type: "supplier", sent_at: "2026-11-15T00:00:00Z" })];
    expect(pickEdits(pairs, "Rick@synetiq.co.uk", "supplier", 3).map((p) => p.to)).toEqual(["rick@synetiq.co.uk", "b@x.co", "a@x.co"]);
  });
});

describe("portfolio", () => {
  const entries = [{ name: "a", kind: "cold email / first touch", text: "" }, { name: "b", kind: "double intro / warm follow-up after a call", text: "" },
    { name: "c", kind: "decline", text: "" }];
  it("gives a first email the cold and intro examples, an ongoing one the follow-ups", () => {
    expect(pickPortfolio(entries, true).map((e) => e.name)).toEqual(["a", "b"]);
    expect(pickPortfolio(entries, false).map((e) => e.name)).toEqual(["b"]);
    expect(pickPortfolio([{ name: "x", kind: "cold intro / first touch", text: "" }], false)).toEqual([]); // not for Rick
  });
  it("keeps the rules that make it his", () => {
    expect(CHAT_EMAIL_RULES.join(" ")).toMatch(/word for word/);
    expect(CHAT_EMAIL_RULES.join(" ")).toMatch(/never as a Gmail draft/);
  });
  it("reads the thread first, writes a gist as natural sentences, checks what it says is done, and names everyone for a call", () => {
    const rules = CHAT_EMAIL_RULES.join(" ");
    expect(rules).toMatch(/read the email first with relay_email/);
    expect(rules).toMatch(/read_token/);
    expect(rules).toMatch(/gives a gist/);
    expect(rules).toMatch(/alex_words: true only for an email he wrote out or pasted himself/);
    expect(rules).toMatch(/DocuSign "Completed"/);
    expect(rules).toContain("a few times that work for you and {colleague on the thread}");
    expect(rules).not.toMatch(/Keep every sentence he gave word for word/);
  });
});

describe("plain email", () => {
  it("strips the markdown a chat slips in, and keeps simple bullets", () => {
    const md = "Hi Rick,\n\n- **BMW i4 M50, 13377810:** could you send the test report?\n• **Audi e-tron:** test reports if possible\n\n\n\nThanks,\nAlex";
    expect(plainEmail(md)).toBe("Hi Rick,\n\n- BMW i4 M50, 13377810: could you send the test report?\n- Audi e-tron: test reports if possible\n\nThanks,\nAlex");
  });
});

describe("sign-off by sender", () => {
  it("signs a team inbox as the team and Alex's own address as Alex", () => {
    expect(signOffFor("Hi Rob,\n\nThanks for this.\n\nThanks,\nAlex", "supply")).toBe("Hi Rob,\n\nThanks for this.\n\nThanks,\nThe ReBattery team");
    expect(signOffFor("Hi Rob,\n\nThanks.\n\nBest,\nThe ReBattery team", "alex")).toBe("Hi Rob,\n\nThanks.\n\nBest,\nAlex");
    expect(signOffFor("Hi Rob,\n\nThanks.\n\nBest,\nAlex", "alex")).toBe("Hi Rob,\n\nThanks.\n\nBest,\nAlex");
    // Sender not known yet (a new supply@ reply): the team sign-off is left alone, never turned into "Alex".
    expect(signOffFor("Hi Rob,\n\nThanks.\n\nBest,\nThe ReBattery team", null)).toBe("Hi Rob,\n\nThanks.\n\nBest,\nThe ReBattery team");
  });
});
