/**
 * DeepSeek rule pack (Card 2, offline). Official pricing windows verified
 * against the provider docs: Monday-Friday UTC 01:00-04:00 and 06:00-10:00
 * are peak (Chinese statutory holidays excluded), everything else is
 * off-peak at half price. No holiday calendar is fabricated here: hosts
 * pass the calendar in, and a missing/expired one warns and counts as
 * non-holiday.
 */
import type { ProviderRulePack } from './types.ts';
import { mergeSection } from './types.ts';
import { evaluateSchedule, isHoliday, type ScheduleEval } from '../schedule.ts';
import type { CalendarDef, ScheduleDef } from '../types.ts';

export const DEEPSEEK_OFFPEAK_SCHEDULE = 'deepseek-offpeak';
export const DEEPSEEK_OFFPEAK_FACTOR = 0.5;

export const DEEPSEEK_RULE_PACK: ProviderRulePack & { offpeakFactor: number } = {
  id: 'deepseek',
  version: 1,
  validUntil: '2026-12-31',
  description: 'Official peak windows UTC Mon-Fri 01:00-04:00 and 06:00-10:00 (holidays excluded); off-peak factor 0.5.',
  offpeakFactor: DEEPSEEK_OFFPEAK_FACTOR,
};

export function deepseekOffpeakSchedule(): ScheduleDef {
  return {
    timezone: 'UTC',
    peak: {
      weekdays: ['Mon', 'Tue', 'Wed', 'Thu', 'Fri'],
      windows: ['01:00-04:00', '06:00-10:00'],
      holidaysExcluded: 'cn-2026',
    },
  };
}

export interface DeepseekPeakEval extends ScheduleEval {
  holiday: boolean;
}

/** Evaluate the DeepSeek peak/off-peak state at an instant with an optional holiday calendar. */
export function deepseekPeakAt(now: Date, calendar?: CalendarDef): DeepseekPeakEval {
  const schedule = deepseekOffpeakSchedule();
  const policy = { calendars: calendar ? { 'cn-2026': calendar } : {} };
  const ev = evaluateSchedule(schedule, policy as any, now);
  const holiday = calendar ? isHoliday(calendar, now, schedule.timezone, []) : false;
  return { ...ev, holiday };
}

/** Effective price factor at an instant: 0.5 off-peak, 1 at list price in peak.
 * Past the pack validUntil date the discount is not assumed (full price). */
export function deepseekPriceFactorAt(now: Date, calendar?: CalendarDef): number {
  if (DEEPSEEK_RULE_PACK.validUntil && now.toISOString().slice(0, 10) > DEEPSEEK_RULE_PACK.validUntil) return 1;
  return deepseekPeakAt(now, calendar).peak ? 1 : DEEPSEEK_OFFPEAK_FACTOR;
}

/** Fill deepseek-offpeak schedule defaults into a raw policy; explicit policy wins. */
export function applyDeepseekDefaults<T extends Record<string, any>>(raw: T): T {
  const schedules = mergeSection({ [DEEPSEEK_OFFPEAK_SCHEDULE]: deepseekOffpeakSchedule() }, (raw as any).schedules);
  return { ...raw, schedules } as T;
}
