import { describe, expect, it } from "vitest";
import type { Want } from "@/lib/crm-postgres/demand-tracker";
import { agoLabel, daysSince, waitingLabel } from "./demand-view";

const today = new Date("2026-12-06T15:00:00Z");
const want = (patch: Partial<Want>) => ({ waiting_on: "us", waiting_since: "2026-11-26", asked_on: "2026-11-26", ...patch }) as Want;

describe("demand page labels", () => {
  it("counts whole days", () => {
    expect(daysSince("2026-11-26", today)).toBe(10);
    expect(daysSince("2026-12-06", today)).toBe(0);
    expect(daysSince(null, today)).toBeNull();
  });

  it("shows a wait on us in days, late from one day, and an answered want as on them", () => {
    expect(waitingLabel(want({}), today)).toEqual({ text: "10 d", late: true });
    expect(waitingLabel(want({ waiting_since: "2026-12-06" }), today)).toEqual({ text: "today", late: false });
    expect(waitingLabel(want({ waiting_on: "them" }), today)).toEqual({ text: "on them", late: false });
  });

  it("says when the matches were last checked", () => {
    const now = Date.parse("2026-12-06T15:00:00Z");
    expect(agoLabel(null, now)).toBe("Not checked yet");
    expect(agoLabel("2026-12-06T14:59:30Z", now)).toBe("Checked just now");
    expect(agoLabel("2026-12-06T14:20:00Z", now)).toBe("Last checked 40 minutes ago");
    expect(agoLabel("2026-12-06T09:00:00Z", now)).toBe("Last checked 6 hours ago");
    expect(agoLabel("2026-12-02T15:00:00Z", now)).toBe("Last checked 4 days ago");
  });
});
