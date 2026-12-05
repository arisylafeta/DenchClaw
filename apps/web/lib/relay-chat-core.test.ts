import { describe, expect, it } from "vitest";
import { clip, draftFlags, draftStatus, pastDates, relativeDay } from "./relay-chat-core";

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
  it("lists gaps, past dates, stale 'tomorrow' and attachments", () => {
    const body = "Hi Fabio,\n\n[BLANK: does tomorrow, Tue 1 Dec work] Please see the PO attached.";
    expect(draftFlags(body, "2026-11-30T13:00:00Z", now)).toEqual([
      "1 gap to fill", "mentions past date: Tue 1 Dec", "says today or tomorrow, but was written on an earlier day",
      "mentions an attachment: Relay can't attach files yet",
    ]);
    expect(draftFlags("Hi Carl, the i4 pack is unlocked.", "2026-12-05T08:00:00Z", now)).toEqual([]);
    expect(relativeDay("Speak tomorrow", "2026-12-05T08:00:00Z", now)).toBe(false);
  });
  it("clips long text", () => {
    expect(clip("a".repeat(10), 5)).toBe("aaaa…");
  });
});
