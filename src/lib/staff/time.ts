// Clock times for the staff app. Times are stored in UTC and shown, entered
// and grouped into weeks in UK time, whatever the server's or phone's own zone.

export const UK = 'Europe/London';

const partsFormat = new Intl.DateTimeFormat('en-GB', {
  timeZone: UK, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit', weekday: 'short',
});

export interface UkParts { date: string; time: string; weekday: string }

/** The UK calendar date (YYYY-MM-DD), time (HH:MM) and weekday of an instant. */
export function ukParts(instant: Date | string): UkParts {
  const parts: Record<string, string> = {};
  for (const p of partsFormat.formatToParts(new Date(instant))) parts[p.type] = p.value;
  return { date: `${parts.year}-${parts.month}-${parts.day}`, time: `${parts.hour}:${parts.minute}`, weekday: parts.weekday };
}

/** Minutes UK time is ahead of UTC at an instant (0 in winter, 60 in summer). */
function ukOffsetMinutes(instant: Date): number {
  const { date, time } = ukParts(instant);
  const asUtc = Date.parse(`${date}T${time}:00Z`);
  return Math.round((asUtc - Math.floor(instant.getTime() / 60_000) * 60_000) / 60_000);
}

/** The instant at which UK clocks read the given date and time. */
export function ukToUtc(date: string, time: string): Date {
  const naive = Date.parse(`${date}T${time}:00Z`);
  if (Number.isNaN(naive)) throw new Error(`Not a date and time: ${date} ${time}`);
  let instant = new Date(naive - ukOffsetMinutes(new Date(naive)) * 60_000);
  // Either side of a clock change the first guess can be an hour out
  instant = new Date(naive - ukOffsetMinutes(instant) * 60_000);
  return instant;
}

export function addDays(date: string, days: number): string {
  const d = new Date(`${date}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** The Monday of the week a date falls in. */
export function weekStart(date: string): string {
  const day = new Date(`${date}T12:00:00Z`).getUTCDay();   // 0 = Sunday
  return addDays(date, -((day + 6) % 7));
}

export const isDate = (value: unknown): value is string =>
  typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(Date.parse(`${value}T12:00:00Z`));

export const isTime = (value: unknown): value is string =>
  typeof value === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(value);

/** "Mon 7 Dec" */
export function dayLabel(date: string): string {
  return new Date(`${date}T12:00:00Z`).toLocaleDateString('en-GB', { timeZone: 'UTC', weekday: 'short', day: 'numeric', month: 'short' });
}

/** Whole and part hours between two instants, e.g. 6.25. */
export function hoursBetween(from: string | Date, to: string | Date): number {
  return (new Date(to).getTime() - new Date(from).getTime()) / 3_600_000;
}

/** 6.25 → "6h 15m" */
export function hoursLabel(hours: number): string {
  const minutes = Math.max(0, Math.round(hours * 60));
  return `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, '0')}m`;
}

// ---- Months (YYYY-MM) ----

export const isMonth = (value: unknown): value is string =>
  typeof value === 'string' && /^\d{4}-(0[1-9]|1[0-2])$/.test(value);

export function monthBounds(month: string): { from: string; to: string } {
  const [year, m] = month.split('-').map(Number);
  const last = new Date(Date.UTC(year, m, 0)).getUTCDate();
  return { from: `${month}-01`, to: `${month}-${String(last).padStart(2, '0')}` };
}

export function shiftMonth(month: string, by: number): string {
  const [year, m] = month.split('-').map(Number);
  return new Date(Date.UTC(year, m - 1 + by, 1)).toISOString().slice(0, 7);
}

/** "Nov 26" */
export function monthLabel(month: string, style: 'short' | 'long' = 'short'): string {
  const date = new Date(`${month}-01T12:00:00Z`);
  return style === 'long'
    ? date.toLocaleDateString('en-GB', { month: 'long', year: 'numeric', timeZone: 'UTC' })
    : `${date.toLocaleDateString('en-GB', { month: 'short', timeZone: 'UTC' })} ${month.slice(2, 4)}`;
}

/** "Monday 19 October 2026" */
export function longDate(date: string): string {
  // Some runtimes put a comma after the weekday and some do not
  return new Date(`${date}T12:00:00Z`).toLocaleDateString('en-GB', { timeZone: 'UTC', weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' }).replace(/,/g, '');
}

/**
 * The last day of the hours paid in a month. Staff are paid before the month
 * ends, for the hours up to the end of its third working week: weeks run
 * Monday to Sunday, and a week is the month's first if any of its Monday to
 * Friday falls in the month. Hours after that day go on the next month's pay.
 */
export function payCutoff(month: string): string {
  const first = `${month}-01`;
  const monday = weekStart(first);
  // The 1st on a Saturday or Sunday: that week has no working day in the month
  const firstWeek = addDays(monday, 5) <= first ? addDays(monday, 7) : monday;
  return addDays(firstWeek, 20);
}
