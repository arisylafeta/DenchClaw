/**
 * Call slots for a reply, the pure part: Alex's rules for offering two times to talk, applied to his calendar's events.
 * The desk reads the calendar (Google Calendar, read only) and passes the timed events in; this picks the slots.
 *
 * Alex's rules (30 Nov 2026):
 * - Afternoons, 12:00 to 18:00 UK time. Mornings only when they are in Asia (then 08:00 to 18:00, earliest first).
 * - Never within 30 minutes of another event, before or after.
 * - Tuesday, Wednesday or Thursday first; Monday and Friday are fine otherwise. A very busy Tuesday drops behind
 *   Wednesday and Thursday.
 * - When their time zone is known, the time must also be 09:00 to 18:00 for them.
 */

export const SLOT_RULES = {
  zone: "Europe/London",
  window: { from: 12 * 60, to: 18 * 60 },
  asiaWindow: { from: 8 * 60, to: 18 * 60 },
  theirHours: { from: 9 * 60, to: 18 * 60 },
  bufferMinutes: 30,
  stepMinutes: 30,
  lookaheadWeekdays: 10,
  /** A Tuesday with this many events, or this many booked minutes between 09:00 and 18:00, counts as very busy. */
  busyTuesday: { events: 4, minutes: 180 },
} as const;

export type Busy = { start: string; end: string };
export type Slot = { start: string; end: string; uk: string; theirs: string | null };

const MIN = 60_000;

/** Wall-clock parts of an instant in a time zone. */
function parts(t: number, zone: string) {
  const f = new Intl.DateTimeFormat("en-GB", { timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", weekday: "short", hourCycle: "h23" });
  const p = Object.fromEntries(f.formatToParts(new Date(t)).map((x) => [x.type, x.value]));
  return { y: +p.year, m: +p.month, d: +p.day, hh: +p.hour, mm: +p.minute, weekday: p.weekday as string };
}

/** The instant when the wall clock in `zone` shows this date and minute of the day. */
export function zoned(y: number, m: number, d: number, minuteOfDay: number, zone: string): number {
  const wall = Date.UTC(y, m - 1, d, 0, minuteOfDay);
  let t = wall;
  for (let i = 0; i < 3; i++) {
    const p = parts(t, zone);
    const shown = Date.UTC(p.y, p.m - 1, p.d, p.hh, p.mm);
    t += wall - shown;
  }
  return t;
}

export const isAsia = (zone: string | null | undefined) => !!zone && /^Asia\//.test(zone);

export function validZone(zone: string | null | undefined): string | null {
  if (!zone) return null;
  try {
    new Intl.DateTimeFormat("en-GB", { timeZone: zone });
    return zone;
  } catch {
    return null;
  }
}

const label = (t: number, zone: string) => {
  const s = new Intl.DateTimeFormat("en-GB", { timeZone: zone, weekday: "short", day: "numeric", month: "short", hour: "numeric", minute: "2-digit", hour12: true }).format(new Date(t));
  return s.replace(" am", "am").replace(" pm", "pm").replace(":00", "");
};
const clock = (t: number, zone: string) =>
  new Intl.DateTimeFormat("en-GB", { timeZone: zone, hour: "numeric", minute: "2-digit", hour12: true }).format(new Date(t)).replace(" am", "am").replace(" pm", "pm").replace(":00", "");

/**
 * Two times to offer, best first. busy: Alex's timed calendar events (leave out all-day, free and declined ones).
 * theirZone: their IANA time zone when known. Fewer than two come back only when the next ten weekdays are full.
 */
export function callSlots(input: { busy: Busy[]; now: Date; theirZone?: string | null; minutes?: number; count?: number }): Slot[] {
  const R = SLOT_RULES;
  const minutes = input.minutes ?? 30;
  const count = input.count ?? 2;
  const theirZone = validZone(input.theirZone);
  const window = isAsia(theirZone) ? R.asiaWindow : R.window;
  const busy = input.busy.map((b) => ({ s: Date.parse(b.start), e: Date.parse(b.end) })).filter((b) => Number.isFinite(b.s) && Number.isFinite(b.e) && b.e > b.s);
  const free = (s: number, e: number) => !busy.some((b) => b.s < e + R.bufferMinutes * MIN && b.e > s - R.bufferMinutes * MIN);
  const theirsOk = (s: number, e: number) => {
    if (!theirZone || isAsia(theirZone)) return true;
    const a = parts(s, theirZone), b = parts(e, theirZone);
    const from = a.hh * 60 + a.mm, to = b.hh * 60 + b.mm;
    return a.d === b.d && from >= R.theirHours.from && to <= R.theirHours.to;
  };

  // The next weekdays in UK time, from tomorrow.
  const today = parts(input.now.getTime(), R.zone);
  const days: { y: number; m: number; d: number; weekday: string; index: number }[] = [];
  for (let i = 1; days.length < R.lookaheadWeekdays && i < 30; i++) {
    const t = zoned(today.y, today.m, today.d, 12 * 60, R.zone) + i * 24 * 60 * MIN;
    const p = parts(t, R.zone);
    if (p.weekday === "Sat" || p.weekday === "Sun") continue;
    days.push({ y: p.y, m: p.m, d: p.d, weekday: p.weekday, index: days.length });
  }
  const busyTuesday = (day: (typeof days)[number]) => {
    const s = zoned(day.y, day.m, day.d, 9 * 60, R.zone), e = zoned(day.y, day.m, day.d, 18 * 60, R.zone);
    const on = busy.filter((b) => b.s < e && b.e > s);
    const booked = on.reduce((n, b) => n + (Math.min(b.e, e) - Math.max(b.s, s)) / MIN, 0);
    return on.length >= R.busyTuesday.events || booked >= R.busyTuesday.minutes;
  };
  const tier = (day: (typeof days)[number]) =>
    day.weekday === "Wed" || day.weekday === "Thu" ? 0 : day.weekday === "Tue" ? (busyTuesday(day) ? 1 : 0) : 2;
  // The coming working week first; within it Tue-Thu, then a busy Tuesday, then Mon and Fri.
  const ranked = [...days].sort((a, b) => Math.floor(a.index / 5) - Math.floor(b.index / 5) || tier(a) - tier(b) || a.index - b.index);

  const firstFree = (day: (typeof days)[number], after = 0) => {
    for (let m = window.from; m + minutes <= window.to; m += R.stepMinutes) {
      const s = zoned(day.y, day.m, day.d, m, R.zone), e = s + minutes * MIN;
      if (s >= after && free(s, e) && theirsOk(s, e)) return s;
    }
    return null;
  };
  const picked: number[] = [];
  for (const day of ranked) {
    if (picked.length >= count) break;
    const s = firstFree(day);
    if (s !== null) picked.push(s);
  }
  // Not enough days: a second time on a day already picked, at least two hours later.
  for (const s of [...picked]) {
    if (picked.length >= count) break;
    const p = parts(s, R.zone);
    const later = firstFree({ y: p.y, m: p.m, d: p.d, weekday: p.weekday, index: 0 }, s + 2 * 60 * MIN);
    if (later !== null) picked.push(later);
  }
  return picked.slice(0, count).map((s) => ({
    start: new Date(s).toISOString(), end: new Date(s + minutes * MIN).toISOString(),
    uk: `${label(s, R.zone)} UK time`,
    theirs: theirZone && theirZone !== R.zone ? `${clock(s, theirZone)} ${theirZone.split("/").pop()!.replace(/_/g, " ")} time` : null,
  }));
}
