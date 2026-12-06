import { describe, expect, it } from "vitest";
import { addressForms, CALL_GAP_FLAG, cardSummary, clip, draftChecks, draftFlags, draftGaps, draftStatus, pastDates, relativeDay } from "./relay-chat-core";

const now = new Date("2026-12-05T10:00:00Z");

describe("draftStatus", () => {
  it("is stale when they or we wrote after the draft", () => {
    expect(draftStatus("2026-11-30T13:00:00Z", { at: "2026-12-04T09:00:00Z", inbound: true })).toBe("stale");
    expect(draftStatus("2026-11-30T13:00:00Z", { at: "2026-12-01T09:00:00Z", inbound: false })).toBe("stale");
  });
  it("is ready when nothing came after, and no draft when there is none", () => {
    expect(draftStatus("2026-12-04T13:00:00Z", { at: "2026-12-04T09:00:00Z", inbound: true })).toBe("ready");
    expect(draftStatus(null, null)).toBe("no draft");
  });
});

describe("pastDates", () => {
  it("finds call times and deadlines that have gone", () => {
    expect(pastDates("Does tomorrow, Tue 1 Dec, 15:05 work? Or Wednesday 9 December?", now)).toEqual(["Tue 1 Dec"]);
  });
  it("reads a January date in December as next year", () => {
    expect(pastDates("We can collect on 12 January.", now)).toEqual([]);
  });
});

describe("draft flags", () => {
  it("lists a call-time gap, past dates, stale 'tomorrow' and attachments", () => {
    const body = "Hi Fabio,\n\n[BLANK: does tomorrow, Tue 1 Dec, 15:05 work] Please see the PO attached.";
    expect(draftFlags(body, "2026-11-30T13:00:00Z", now)).toEqual([
      CALL_GAP_FLAG, "says today or tomorrow, but was written on an earlier day",
      "says something is attached, but nothing is",
    ]);
    expect(draftFlags("Hi Carl, the i4 pack is unlocked.", "2026-12-05T08:00:00Z", now)).toEqual([]);
    expect(relativeDay("Speak tomorrow", "2026-12-05T08:00:00Z", now)).toBe(false);
  });
  it("asks Alex to check past dates rather than calling them wrong", () => {
    expect(draftChecks("Rick agreed the refund on 10 Nov.", now)).toEqual(["mentions past date: 10 Nov, fine if it's about what already happened"]);
    expect(draftFlags("Rick agreed the refund on 10 Nov.", "2026-12-05T08:00:00Z", now)).toEqual([]);
  });
  it("clips long text", () => {
    expect(clip("a".repeat(10), 5)).toBe("aaaa…");
  });
});

describe("gaps and the card line", () => {
  it("splits Alex's gaps from call times and leaves price gaps to Relay", () => {
    const body = "[BLANK: Alex's WhatsApp number] [BLANK: price for i4 pack (ref s1)] [BLANK: does Monday 7 Dec, 15:05 CET work, or an alternative time] [BLANK: lead time for 12 packs]";
    expect(draftGaps(body)).toEqual({
      needsYou: ["Alex's WhatsApp number", "lead time for 12 packs"],
      callTimes: ["does Monday 7 Dec, 15:05 CET work, or an alternative time"],
    });
    expect(draftFlags("[BLANK: offer figure]", "2026-12-05T08:00:00Z", now)).toEqual([]); // a gap for Alex isn't "wrong"
  });
  it("sums a card up in one line", () => {
    expect(cardSummary("ready", 0, 0)).toBe("ready");
    expect(cardSummary("ready", 0, 1)).toBe("ready · 1 needs you");
    expect(cardSummary("ready", 2, 1)).toBe("2 wrong · 1 needs you");
    expect(cardSummary("stale", 2, 1)).toBe("stale");
  });
});

describe("finding a person by name", () => {
  it("tries the usual address forms of a full name", () => {
    expect(addressForms(["brian", "dargan"])).toContain("bdargan");
    expect(addressForms(["andrew", "stock"])).toContain("astock");
    expect(addressForms(["lubomir", "vojta"])).toContain("vojta.lubomir");
    expect(addressForms(["fabio"])).toEqual([]);
  });
});

describe("attachments", () => {
  it("warns only when a draft says attached and carries no file", () => {
    expect(draftFlags("Please see the report attached.", "2026-12-05T08:00:00Z", now, 0)).toEqual(["says something is attached, but nothing is"]);
    expect(draftFlags("Please see the report attached.", "2026-12-05T08:00:00Z", now, 1)).toEqual([]);
  });
});
