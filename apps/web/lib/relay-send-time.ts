/**
 * Send-later times for Relay, in London time. Alex often clears mail late at night and wants replies to land the next
 * morning: the quick picks are 8:00, 9:00 and 10:00 on the next working-hours day, plus Monday 8:00 when that day is a weekend.
 */

/** How long Send holds an email so Alex can undo it. */
export const UNDO_SEND_SECONDS = 30;

const ZONE = "Europe/London";

/** The London wall-clock parts of an instant. */
function londonParts(at: Date): { year: number; month: number; day: number; hour: number; minute: number; weekday: number } {
  const parts = new Intl.DateTimeFormat("en-GB", { timeZone: ZONE, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23", weekday: "short" }).formatToParts(at);
  const get = (type: string) => parts.find((p) => p.type === type)!.value;
  return { year: +get("year"), month: +get("month"), day: +get("day"), hour: +get("hour") % 24, minute: +get("minute"), weekday: ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(get("weekday")) };
}

/** The instant a London wall-clock time happens ("2026-11-09", "08:00"). Handles the BST/GMT switch. */
export function londonWallToUtc(date: string, time: string): Date {
  const [y, mo, d] = date.split("-").map(Number);
  const [h, mi] = time.split(":").map(Number);
  const wall = Date.UTC(y, mo - 1, d, h, mi);
  let guess = wall;
  for (let k = 0; k < 3; k++) {
    const p = londonParts(new Date(guess));
    const shown = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute);
    guess += wall - shown;
  }
  return new Date(guess);
}

export const MAX_SCHEDULE_DAYS = 60;

/** Why a send-later time can't be used, or null when it can: at least 2 minutes ahead and within 60 days. */
export function sendAtProblem(at: Date, now = new Date()): string | null {
  if (!Number.isFinite(at.getTime())) return "Pick a valid time.";
  if (at.getTime() < now.getTime() + 2 * 60_000) return "Pick a time in the future.";
  if (at.getTime() > now.getTime() + MAX_SCHEDULE_DAYS * 86_400_000) return `Pick a time within ${MAX_SCHEDULE_DAYS} days.`;
  return null;
}
