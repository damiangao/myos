/**
 * Schedule / calendar evaluation (Card 1). Pure functions over an injected
 * instant; the only timezone machinery is Intl.DateTimeFormat, which
 * validates IANA zones and gives wall-clock parts in any zone.
 */
import type { CalendarDef, CompiledPolicy, ScheduleDef } from './types.ts';

export interface ScheduleEval {
  /** True when the instant is inside a peak window (and not an excluded holiday). */
  peak: boolean;
  active: boolean;
  warnings: string[];
  /** Local date (YYYY-MM-DD) of the instant in the calendar timezone, if any. */
  localDate?: string;
}

export function isValidTimezone(tz: string): boolean {
  if (!tz || typeof tz !== 'string') return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/** Wall-clock parts of an instant in a timezone. */
export function zonedParts(now: Date, tz: string): { year: number; month: number; day: number; hour: number; minute: number; weekday: string } {
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23', weekday: 'short',
  });
  const parts: Record<string, string> = {};
  for (const p of fmt.formatToParts(now)) parts[p.type] = p.value;
  return {
    year: Number(parts.year), month: Number(parts.month), day: Number(parts.day),
    hour: Number(parts.hour) % 24, minute: Number(parts.minute),
    weekday: parts.weekday ?? '',
  };
}

export function zonedDateString(now: Date, tz: string): string {
  const p = zonedParts(now, tz);
  return `${p.year}-${String(p.month).padStart(2, '0')}-${String(p.day).padStart(2, '0')}`;
}

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

/** Parse "HH:MM-HH:MM" into [startMin, endMin); both must be valid and start < end. */
export function parseWindow(w: string): [number, number] | undefined {
  const m = /^(\d{2}):(\d{2})-(\d{2}):(\d{2})$/.exec(w ?? '');
  if (!m) return undefined;
  const start = Number(m[1]) * 60 + Number(m[2]);
  const end = Number(m[3]) * 60 + Number(m[4]);
  if (Number(m[1]) > 23 || Number(m[3]) > 23 || Number(m[2]) > 59 || Number(m[4]) > 59) return undefined;
  if (start >= end) return undefined;
  return [start, end];
}

export function isHoliday(calendar: CalendarDef, now: Date, scheduleTz: string, warnings: string[]): boolean {
  const tz = calendar.timezone ?? scheduleTz ?? 'UTC';
  if (!isValidTimezone(tz)) {
    warnings.push(`calendar timezone ${tz} is invalid; treated as non-holiday`);
    return false;
  }
  const local = zonedDateString(now, tz);
  if (calendar.validUntil && local > calendar.validUntil) {
    warnings.push(`calendar expired after ${calendar.validUntil}; treated as non-holiday`);
    return false;
  }
  return (calendar.holidays ?? []).includes(local);
}

export function evaluateSchedule(
  schedule: ScheduleDef,
  policy: Pick<CompiledPolicy, 'calendars'>,
  now: Date,
): ScheduleEval {
  const warnings: string[] = [];
  const parts = zonedParts(now, schedule.timezone);
  const weekdayOk = (schedule.peak.weekdays ?? []).includes(parts.weekday);
  const minutes = parts.hour * 60 + parts.minute;
  const inWindow = (schedule.peak.windows ?? []).some((w) => {
    const parsed = parseWindow(w);
    return parsed ? minutes >= parsed[0] && minutes < parsed[1] : false;
  });
  let holiday = false;
  let localDate: string | undefined;
  const calName = schedule.peak.holidaysExcluded;
  if (calName) {
    const calendar = policy.calendars[calName];
    if (!calendar) {
      warnings.push(`calendar ${calName} is missing; treated as non-holiday`);
    } else {
      const tz = calendar.timezone ?? schedule.timezone;
      localDate = zonedDateString(now, tz);
      holiday = isHoliday(calendar, now, schedule.timezone, warnings);
      if (!holiday && warnings.length && calendar.validUntil && localDate > calendar.validUntil) {
        // isHoliday already recorded the expiry warning.
      }
    }
  }
  const peak = weekdayOk && inWindow && !holiday;
  // A schedule describes its peak period; the named period (e.g.
  // "offpeak") is active outside peak: weekends and excluded holidays
  // are active all day, weekdays outside the windows are active.
  return { peak, active: !peak, warnings, localDate };
}

/** Weekday helper used by provider packs and tests. */
export function weekdayShort(now: Date, tz: string): string {
  return zonedParts(now, tz).weekday;
}
export { WEEKDAYS };
