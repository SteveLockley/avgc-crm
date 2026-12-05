// Rota shifts as a calendar file (.ics) that phone calendars can add.

import type { Shift } from './clock';

const stamp = (iso: string | Date) => new Date(iso).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
const escapeText = (text: string) => text.replace(/\\/g, '\\\\').replace(/;/g, '\;').replace(/,/g, '\\,').replace(/\r?\n/g, '\\n');

export function shiftsCalendar(shifts: Shift[], options: { role?: string | null; now?: Date } = {}): string {
  const now = options.now || new Date();
  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Alnmouth Village Golf Club//Staff rota//EN',
    'CALSCALE:GREGORIAN',
    'METHOD:PUBLISH',
    'X-WR-CALNAME:AVGC shifts',
  ];
  for (const shift of shifts) {
    if (shift.kind !== 'shift') continue;
    lines.push(
      'BEGIN:VEVENT',
      // The same shift always has the same UID, so adding a week twice updates it instead of doubling up
      `UID:shift-${shift.id}@alnmouthvillage.golf`,
      `DTSTAMP:${stamp(now)}`,
      `DTSTART:${stamp(shift.starts_at)}`,
      `DTEND:${stamp(shift.ends_at)}`,
      `SUMMARY:${escapeText(options.role ? `AVGC shift (${options.role})` : 'AVGC shift')}`,
      'LOCATION:Alnmouth Village Golf Club',
      ...(shift.note ? [`DESCRIPTION:${escapeText(shift.note)}`] : []),
      'END:VEVENT'
    );
  }
  lines.push('END:VCALENDAR');
  return lines.join('\r\n') + '\r\n';
}
