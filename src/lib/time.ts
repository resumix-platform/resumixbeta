// Time helpers. All user-facing times are India Standard Time (UTC+05:30).

export const IST_OFFSET_MIN = 330;
export const MIN = 60_000;
export const HOUR = 60 * MIN;
export const DAY = 24 * HOUR;

export type Clock = { now: () => number };
export const systemClock: Clock = { now: () => Date.now() };

export function iso(ms: number): string {
  return new Date(ms).toISOString();
}

/** Parts of a timestamp in IST. */
export function istParts(ms: number) {
  const d = new Date(ms + IST_OFFSET_MIN * MIN);
  return {
    year: d.getUTCFullYear(),
    month: d.getUTCMonth() + 1,
    day: d.getUTCDate(),
    hour: d.getUTCHours(),
    minute: d.getUTCMinutes(),
  };
}

/** "2026-12" style key for the IST calendar month (free allowance resets monthly). */
export function istMonthKey(ms: number): string {
  const p = istParts(ms);
  return `${p.year}-${String(p.month).padStart(2, '0')}`;
}

/** "2026-12-11" style key for the IST day (agent daily budgets). */
export function istDayKey(ms: number): string {
  const p = istParts(ms);
  return `${p.year}-${String(p.month).padStart(2, '0')}-${String(p.day).padStart(2, '0')}`;
}

/** Quiet hours for users: 9 PM to 8 AM IST. OTPs are exempt. */
export function inQuietHours(ms: number): boolean {
  const h = istParts(ms).hour;
  return h >= 21 || h < 8;
}

/** Next moment quiet hours end (8:00 AM IST). */
export function quietHoursEnd(ms: number): number {
  const p = istParts(ms);
  const base = Date.UTC(p.year, p.month - 1, p.day, 8, 0) - IST_OFFSET_MIN * MIN;
  return p.hour >= 21 ? base + DAY : base;
}

/** Format a timestamp for messages, e.g. "Thu 11 Dec, 4:30 PM". */
export function fmtIst(ms: number): string {
  const d = new Date(ms + IST_OFFSET_MIN * MIN);
  const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  let h = d.getUTCHours();
  const m = d.getUTCMinutes();
  const ampm = h >= 12 ? 'PM' : 'AM';
  h = h % 12 || 12;
  return `${days[d.getUTCDay()]} ${d.getUTCDate()} ${months[d.getUTCMonth()]}, ${h}:${String(m).padStart(2, '0')} ${ampm}`;
}

/** Build a UTC ms timestamp from an IST date and time. */
export function istToMs(year: number, month: number, day: number, hour: number, minute = 0): number {
  return Date.UTC(year, month - 1, day, hour, minute) - IST_OFFSET_MIN * MIN;
}
