import { describe, expect, it } from "vitest";
import { callSlots, zoned } from "./relay-slots-core";

// Monday 30 Nov 2026, 10:00 UK. The coming week: Tue 1, Wed 2, Thu 3, Fri 4, Mon 7 Dec.
const now = new Date("2026-11-30T10:00:00Z");
const at = (day: number, hhmm: string) => {
  const [h, m] = hhmm.split(":").map(Number);
  return new Date(zoned(2026, 12, day, h * 60 + m, "Europe/London")).toISOString();
};
const ev = (day: number, from: string, to: string) => ({ start: at(day, from), end: at(day, to) });

describe("callSlots", () => {
  it("offers Tuesday and Wednesday afternoons, from 12:00 UK", () => {
    const slots = callSlots({ busy: [], now });
    expect(slots.map((s) => s.start)).toEqual([at(1, "12:00"), at(2, "12:00")]);
    expect(slots[0].uk).toBe("Tue 1 Dec, 12pm UK time");
  });

  it("keeps 30 minutes clear before and after other events", () => {
    const slots = callSlots({ busy: [ev(1, "11:00", "12:15"), ev(1, "13:30", "14:00")], now });
    // 12:45 is 30 min after 12:15, but 12:45-13:15 ends 15 min before 13:30; 14:30 is the first clear start.
    expect(slots[0].start).toBe(at(1, "14:30"));
  });

  it("moves past a very busy Tuesday to Wednesday and Thursday", () => {
    const busy = [ev(1, "09:00", "10:00"), ev(1, "10:30", "11:30"), ev(1, "15:00", "15:30"), ev(1, "16:30", "17:00")];
    const slots = callSlots({ busy, now });
    expect(slots.map((s) => s.start)).toEqual([at(2, "12:00"), at(3, "12:00")]);
  });

  it("uses Monday or Friday only when Tuesday to Thursday are full", () => {
    const full = [1, 2, 3].map((d) => ev(d, "11:00", "18:30"));
    const slots = callSlots({ busy: full, now });
    expect(slots.map((s) => s.start)).toEqual([at(4, "12:00"), at(7, "12:00")]);
  });

  it("keeps to their working hours when their zone is known", () => {
    const slots = callSlots({ busy: [], now, theirZone: "America/Toronto" });
    // 09:00 in Toronto is 14:00 UK in December.
    expect(slots[0].start).toBe(at(1, "14:00"));
    expect(slots[0].theirs).toBe("9am Toronto time");
  });

  it("allows UK mornings for someone in Asia", () => {
    const slots = callSlots({ busy: [], now, theirZone: "Asia/Singapore" });
    expect(slots[0].start).toBe(at(1, "08:00"));
    expect(slots[0].theirs).toBe("4pm Singapore time");
  });

  it("never offers a morning otherwise, and nothing ends after 18:00", () => {
    for (const s of callSlots({ busy: [ev(1, "12:00", "17:00"), ev(2, "12:00", "17:00")], now })) {
      const hour = Number(new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/London", hour: "2-digit", hourCycle: "h23" }).format(new Date(s.start)));
      expect(hour).toBeGreaterThanOrEqual(12);
      expect(Date.parse(s.end)).toBeLessThanOrEqual(zoned(2026, 12, new Date(s.start).getUTCDate(), 18 * 60, "Europe/London"));
    }
  });

  it("ignores an unknown time zone instead of failing", () => {
    expect(callSlots({ busy: [], now, theirZone: "Mars/Olympus" })[0].theirs).toBeNull();
  });
});
