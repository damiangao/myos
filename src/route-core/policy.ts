/**
 * Policy loading and strict validation (Card 1).
 * Every problem carries an exact field path so hosts can report it
 * actionably; nothing is silently ignored and secret-bearing fields are
 * rejected outright.
 */
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import YAML from 'yaml';
import {
  THINKING_LEVELS, type CompiledPolicy, type PolicyCapabilities, type PolicyIssue,
} from './types.ts';
import { isValidTimezone, parseWindow } from './schedule.ts';

export class PolicyValidationError extends Error {
  issues: PolicyIssue[];
  constructor(issues: PolicyIssue[]) {
    super(issues.map((i) => `${i.path}: ${i.message}`).join('\n'));
    this.name = 'PolicyValidationError';
    this.issues = issues;
  }
}

const SECRET_KEY = /api[_-]?key|secret|password|token|credential|auth[_-]?json/i;
const TOP_KEYS = new Set(['version', 'timezone', 'accounts', 'calendars', 'schedules', 'limits', 'offers', 'routes']);
const ACCOUNT_KEYS = new Set(['provider', 'providerId']);
const CALENDAR_KEYS = new Set(['timezone', 'validUntil', 'holidays']);
const SCHEDULE_KEYS = new Set(['timezone', 'peak']);
const PEAK_KEYS = new Set(['weekdays', 'windows', 'holidaysExcluded']);
const LIMIT_KEYS = new Set(['account', 'scope', 'type', 'rpm', 'daily', 'dailyResetTimezone', 'source', 'on429']);
const OFFER_KEYS = new Set(['provider', 'account', 'model', 'thinking', 'thinkingLevels', 'limit', 'price', 'discounts', 'transport']);
const PRICE_KEYS = new Set(['input', 'output', 'cacheRead', 'cacheWrite']);
const DISCOUNT_KEYS = new Set(['when', 'factor']);
const CANDIDATE_KEYS = new Set(['use', 'when']);
const WHEN_KEYS = new Set(['schedule']);
const ROUTE_KEYS = new Set(['candidates', 'extends']);

type Raw = Record<string, any>;
const isObj = (v: unknown): v is Raw => !!v && typeof v === 'object' && !Array.isArray(v);
const isStr = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0;

function stableStringify(v: unknown): string {
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(',')}]`;
  const keys = Object.keys(v as Raw).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify((v as Raw)[k])}`).join(',')}}`;
}

export function policyRevOf(compiled: Omit<CompiledPolicy, 'policyRev'>): string {
  return createHash('sha256').update(stableStringify(compiled)).digest('hex');
}

/** Validate a raw policy object into an immutable compiled policy. Throws
 * PolicyValidationError with path-specific issues on any problem. */
export function validatePolicy(raw: unknown, capabilities?: PolicyCapabilities): CompiledPolicy {
  const issues: PolicyIssue[] = [];
  const add = (path: string, code: string, message: string) => { issues.push({ path, code, message }); };
  const thinkingLevels = capabilities?.thinkingLevels ?? [...THINKING_LEVELS];

  if (!isObj(raw)) {
    throw new PolicyValidationError([{ path: '$', code: 'type', message: 'policy document must be an object' }]);
  }
  for (const key of Object.keys(raw)) {
    if (SECRET_KEY.test(key)) add(key, 'secret-field', `secret-bearing field ${key} is not allowed in policy`);
    else if (!TOP_KEYS.has(key)) add(key, 'unknown-field', `unknown top-level field ${key}`);
  }
  if (raw.version !== 1) add('version', 'version', `unsupported policy version ${String(raw.version)} (expected 1)`);
  if (raw.timezone !== undefined && (typeof raw.timezone !== 'string' || !isValidTimezone(raw.timezone))) {
    add('timezone', 'timezone', `invalid IANA timezone ${String(raw.timezone)}`);
  }

  const accounts: Record<string, any> = {};
  if (raw.accounts !== undefined) {
    if (!isObj(raw.accounts)) add('accounts', 'type', 'accounts must be a mapping');
    else {
      for (const [name, v] of Object.entries(raw.accounts)) {
        const path = `accounts.${name}`;
        if (!isObj(v)) { add(path, 'type', 'account must be a mapping'); continue; }
        for (const k of Object.keys(v)) {
          if (SECRET_KEY.test(k)) add(`${path}.${k}`, 'secret-field', 'secret-bearing field is not allowed');
          else if (!ACCOUNT_KEYS.has(k)) add(`${path}.${k}`, 'unknown-field', `unknown account field ${k}`);
        }
        if (!isStr(v.provider)) add(`${path}.provider`, 'required', 'account provider is required');
        else accounts[name] = { provider: v.provider, ...(isStr(v.providerId) ? { providerId: v.providerId } : {}) };
      }
    }
  }

  const calendars: Record<string, any> = {};
  if (raw.calendars !== undefined) {
    if (!isObj(raw.calendars)) add('calendars', 'type', 'calendars must be a mapping');
    else {
      for (const [name, v] of Object.entries(raw.calendars)) {
        const path = `calendars.${name}`;
        if (!isObj(v)) { add(path, 'type', 'calendar must be a mapping'); continue; }
        for (const k of Object.keys(v)) {
          if (!CALENDAR_KEYS.has(k)) add(`${path}.${k}`, 'unknown-field', `unknown calendar field ${k}`);
        }
        if (v.timezone !== undefined && (typeof v.timezone !== 'string' || !isValidTimezone(v.timezone))) add(`${path}.timezone`, 'timezone', `invalid IANA timezone ${String(v.timezone)}`);
        if (v.validUntil !== undefined && (typeof v.validUntil !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v.validUntil))) add(`${path}.validUntil`, 'date', 'validUntil must be YYYY-MM-DD');
        if (!Array.isArray(v.holidays)) add(`${path}.holidays`, 'required', 'calendar holidays must be a list of YYYY-MM-DD dates');
        else {
          for (const [i, h] of v.holidays.entries()) {
            if (typeof h !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(h)) add(`${path}.holidays[${i}]`, 'date', `invalid holiday date ${String(h)}`);
          }
        }
        calendars[name] = { ...(v.timezone ? { timezone: v.timezone } : {}), ...(v.validUntil ? { validUntil: v.validUntil } : {}), holidays: Array.isArray(v.holidays) ? [...v.holidays] : [] };
      }
    }
  }

  const schedules: Record<string, any> = {};
  if (raw.schedules !== undefined) {
    if (!isObj(raw.schedules)) add('schedules', 'type', 'schedules must be a mapping');
    else {
      for (const [name, v] of Object.entries(raw.schedules)) {
        const path = `schedules.${name}`;
        if (!isObj(v)) { add(path, 'type', 'schedule must be a mapping'); continue; }
        for (const k of Object.keys(v)) if (!SCHEDULE_KEYS.has(k)) add(`${path}.${k}`, 'unknown-field', `unknown schedule field ${k}`);
        if (!isStr(v.timezone) || !isValidTimezone(v.timezone)) add(`${path}.timezone`, 'timezone', `invalid IANA timezone ${String(v.timezone)}`);
        if (!isObj(v.peak)) { add(`${path}.peak`, 'required', 'schedule peak is required'); continue; }
        for (const k of Object.keys(v.peak)) if (!PEAK_KEYS.has(k)) add(`${path}.peak.${k}`, 'unknown-field', `unknown peak field ${k}`);
        const weekdays = v.peak.weekdays;
        if (!Array.isArray(weekdays) || !weekdays.length || weekdays.some((d) => !['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].includes(d as string))) {
          add(`${path}.peak.weekdays`, 'weekday', 'weekdays must be a non-empty list of Mon..Sun');
        }
        const windows = v.peak.windows;
        if (!Array.isArray(windows) || !windows.length) add(`${path}.peak.windows`, 'required', 'peak windows must be a non-empty list');
        else windows.forEach((w, i) => { if (typeof w !== 'string' || !parseWindow(w)) add(`${path}.peak.windows[${i}]`, 'window', `invalid window ${String(w)} (expected HH:MM-HH:MM, start before end)`); });
        if (v.peak.holidaysExcluded !== undefined) {
          if (!isStr(v.peak.holidaysExcluded)) add(`${path}.peak.holidaysExcluded`, 'type', 'holidaysExcluded must be a calendar name');
          else if (!(v.peak.holidaysExcluded in calendars)) add(`${path}.peak.holidaysExcluded`, 'reference', `unknown calendar ${v.peak.holidaysExcluded}`);
        }
        // Normalize only well-formed arrays: malformed weekdays/windows
        // already produced path issues above and must not throw here.
        schedules[name] = { timezone: v.timezone, peak: { weekdays: Array.isArray(weekdays) ? [...weekdays] : [], windows: Array.isArray(windows) ? [...windows] : [], ...(v.peak.holidaysExcluded ? { holidaysExcluded: v.peak.holidaysExcluded } : {}) } };
      }
    }
  }

  const limits: Record<string, any> = {};
  if (raw.limits !== undefined) {
    if (!isObj(raw.limits)) add('limits', 'type', 'limits must be a mapping');
    else {
      for (const [name, v] of Object.entries(raw.limits)) {
        const path = `limits.${name}`;
        if (!isObj(v)) { add(path, 'type', 'limit must be a mapping'); continue; }
        for (const k of Object.keys(v)) {
          if (SECRET_KEY.test(k)) add(`${path}.${k}`, 'secret-field', 'secret-bearing field is not allowed');
          else if (!LIMIT_KEYS.has(k)) add(`${path}.${k}`, 'unknown-field', `unknown limit field ${k}`);
        }
        if (!isStr(v.account)) add(`${path}.account`, 'required', 'limit account is required');
        else if (!(v.account in accounts)) add(`${path}.account`, 'reference', `unknown account ${v.account}`);
        if (v.scope !== undefined && v.scope !== 'account' && v.scope !== 'key') add(`${path}.scope`, 'scope', 'scope must be account or key');
        if (v.type !== undefined && v.type !== 'request-quota') add(`${path}.type`, 'type', 'only request-quota limits are supported');
        for (const f of ['rpm', 'daily'] as const) {
          if (v[f] !== undefined && (typeof v[f] !== 'number' || !Number.isFinite(v[f]) || v[f] <= 0)) add(`${path}.${f}`, 'limit', `${f} must be a positive number`);
        }
        if (v.dailyResetTimezone !== undefined && (typeof v.dailyResetTimezone !== 'string' || !isValidTimezone(v.dailyResetTimezone))) add(`${path}.dailyResetTimezone`, 'timezone', `invalid IANA timezone ${String(v.dailyResetTimezone)}`);
        limits[name] = {
          account: v.account, scope: v.scope ?? 'account', type: v.type ?? 'request-quota',
          ...(v.rpm !== undefined ? { rpm: v.rpm } : {}), ...(v.daily !== undefined ? { daily: v.daily } : {}),
          ...(v.dailyResetTimezone ? { dailyResetTimezone: v.dailyResetTimezone } : {}),
          ...(v.source ? { source: v.source } : {}), ...(v.on429 ? { on429: v.on429 } : {}),
        };
      }
    }
  }

  const offers: Record<string, any> = {};
  if (raw.offers !== undefined) {
    if (!isObj(raw.offers)) add('offers', 'type', 'offers must be a mapping');
    else {
      for (const [name, v] of Object.entries(raw.offers)) {
        const path = `offers.${name}`;
        if (!isObj(v)) { add(path, 'type', 'offer must be a mapping'); continue; }
        for (const k of Object.keys(v)) {
          if (SECRET_KEY.test(k)) add(`${path}.${k}`, 'secret-field', 'secret-bearing field is not allowed in policy');
          else if (!OFFER_KEYS.has(k)) add(`${path}.${k}`, 'unknown-field', `unknown offer field ${k}`);
        }
        if (!isStr(v.provider)) add(`${path}.provider`, 'required', 'offer provider is required');
        if (!isStr(v.account)) add(`${path}.account`, 'required', 'offer account is required');
        else if (!(v.account in accounts)) add(`${path}.account`, 'reference', `unknown account ${v.account}`);
        else if (isStr(v.provider) && accounts[v.account] && accounts[v.account].provider !== v.provider) {
          add(`${path}.account`, 'account-provider-mismatch', `account ${v.account} belongs to provider ${accounts[v.account].provider}, not ${v.provider}`);
        }
        if (!isStr(v.model)) add(`${path}.model`, 'required', 'offer model is required');
        if (v.thinking !== undefined && !thinkingLevels.includes(v.thinking as string)) add(`${path}.thinking`, 'thinking', `unsupported thinking level ${String(v.thinking)}`);
        if (v.thinkingLevels !== undefined) {
          if (!Array.isArray(v.thinkingLevels) || v.thinkingLevels.some((t) => !thinkingLevels.includes(t as string))) {
            add(`${path}.thinkingLevels`, 'thinking', 'thinkingLevels must be a list of supported levels');
          } else if (v.thinking && !v.thinkingLevels.includes(v.thinking)) {
            add(`${path}.thinking`, 'thinking', `thinking ${v.thinking} is not in the offer thinkingLevels`);
          }
        }
        if (v.limit !== undefined) {
          if (!isStr(v.limit)) add(`${path}.limit`, 'type', 'limit must be a limit name');
          else if (!(v.limit in limits)) add(`${path}.limit`, 'reference', `unknown limit ${v.limit}`);
          else if (isStr(v.account) && limits[v.limit] && limits[v.limit].account !== v.account) {
            add(`${path}.limit`, 'account-provider-mismatch', `limit ${v.limit} belongs to account ${limits[v.limit].account}, not ${v.account}`);
          }
        }
        if (v.price !== undefined) {
          if (!isObj(v.price)) add(`${path}.price`, 'type', 'price must be a mapping');
          else {
            for (const k of Object.keys(v.price)) if (!PRICE_KEYS.has(k)) add(`${path}.price.${k}`, 'unknown-field', `unknown price field ${k}`);
            for (const [k, val] of Object.entries(v.price)) {
              if (typeof val !== 'number' || !Number.isFinite(val) || val < 0) add(`${path}.price.${k}`, 'price', `price ${k} must be a non-negative number`);
            }
          }
        }
        if (v.discounts !== undefined) {
          if (!Array.isArray(v.discounts)) add(`${path}.discounts`, 'type', 'discounts must be a list');
          else v.discounts.forEach((d, i) => {
            const dp = `${path}.discounts[${i}]`;
            if (!isObj(d)) { add(dp, 'type', 'discount must be a mapping'); return; }
            for (const k of Object.keys(d)) if (!DISCOUNT_KEYS.has(k)) add(`${dp}.${k}`, 'unknown-field', `unknown discount field ${k}`);
            if (!isObj(d.when) || !isStr(d.when.schedule)) add(`${dp}.when.schedule`, 'required', 'discount schedule is required');
            else if (!(d.when.schedule in schedules)) add(`${dp}.when.schedule`, 'reference', `unknown schedule ${d.when.schedule}`);
            if (typeof d.factor !== 'number' || !Number.isFinite(d.factor) || d.factor <= 0 || d.factor > 1) add(`${dp}.factor`, 'factor', 'discount factor must be in (0, 1]');
          });
        }
        offers[name] = {
          provider: v.provider, account: v.account, model: v.model,
          ...(v.thinking ? { thinking: v.thinking } : {}),
          ...(Array.isArray(v.thinkingLevels) ? { thinkingLevels: [...v.thinkingLevels] } : {}),
          ...(v.limit ? { limit: v.limit } : {}),
          ...(isObj(v.price) ? { price: { ...v.price } } : {}),
          // Normalize only well-formed discounts: malformed entries already
          // produced path issues above and must not crash normalization.
          ...(Array.isArray(v.discounts) ? { discounts: v.discounts.filter((d: any) => isObj(d) && isObj(d.when) && isStr(d.when.schedule)).map((d: any) => ({ when: { schedule: d.when.schedule }, factor: d.factor })) } : {}),
          ...(v.transport ? { transport: v.transport } : {}),
        };
      }
    }
  }

  const rawRoutes: Record<string, any> = {};
  if (raw.routes !== undefined) {
    if (!isObj(raw.routes)) add('routes', 'type', 'routes must be a mapping');
    else {
      for (const [name, v] of Object.entries(raw.routes)) {
        const path = `routes.${name}`;
        if (!isObj(v)) { add(path, 'type', 'route must be a mapping'); continue; }
        for (const k of Object.keys(v)) if (!ROUTE_KEYS.has(k)) add(`${path}.${k}`, 'unknown-field', `unknown route field ${k}`);
        if (v.extends !== undefined && !isStr(v.extends)) add(`${path}.extends`, 'type', 'extends must be a route name');
        if (v.candidates !== undefined) {
          if (!Array.isArray(v.candidates)) add(`${path}.candidates`, 'type', 'candidates must be a list');
          else v.candidates.forEach((c, i) => {
            const cp = `${path}.candidates[${i}]`;
            if (!isObj(c)) { add(cp, 'type', 'candidate must be a mapping'); return; }
            for (const k of Object.keys(c)) if (!CANDIDATE_KEYS.has(k)) add(`${cp}.${k}`, 'unknown-field', `unknown candidate field ${k}`);
            if (!isStr(c.use)) add(`${cp}.use`, 'required', 'candidate use (offer name) is required');
            else if (!(c.use in offers)) add(`${cp}.use`, 'reference', `unknown offer ${c.use}`);
            if (c.when !== undefined) {
              if (!isObj(c.when)) add(`${cp}.when`, 'type', 'when must be a mapping');
              else {
                for (const k of Object.keys(c.when)) if (!WHEN_KEYS.has(k)) add(`${cp}.when.${k}`, 'unknown-field', `unknown when field ${k}`);
                if (c.when.schedule !== undefined) {
                  if (!isStr(c.when.schedule)) add(`${cp}.when.schedule`, 'type', 'when.schedule must be a schedule name');
                  else if (!(c.when.schedule in schedules)) add(`${cp}.when.schedule`, 'reference', `unknown schedule ${c.when.schedule}`);
                }
              }
            }
          });
        }
        rawRoutes[name] = v;
      }
    }
  }

  // Expand extends with cycle detection; a route with no candidates at all fails.
  const routes: Record<string, any> = {};
  const expand = (name: string, stack: string[]): any[] | undefined => {
    if (name in routes) return routes[name].candidates;
    if (stack.includes(name)) {
      add(`routes.${name}`, 'cycle', `route inheritance cycle: ${[...stack, name].join(' -> ')}`);
      return undefined;
    }
    const def = rawRoutes[name];
    if (!def) return undefined;
    let inherited: any[] = [];
    if (def.extends !== undefined) {
      if (!(def.extends in rawRoutes)) { add(`routes.${name}.extends`, 'reference', `unknown route ${def.extends}`); return undefined; }
      const parent = expand(def.extends, [...stack, name]);
      if (parent === undefined) return undefined;
      inherited = parent;
    }
    const own = Array.isArray(def.candidates) ? def.candidates : [];
    // Null/malformed candidates already produced path issues; skip them
    // here so normalization cannot throw an uncaught TypeError.
    const candidates = [...inherited, ...own]
      .filter((c: any) => isObj(c) && isStr(c.use))
      .map((c: any) => ({ use: c.use, ...(c.when?.schedule ? { when: { schedule: c.when.schedule } } : {}) }));
    if (!candidates.length) add(`routes.${name}.candidates`, 'empty-route', `route ${name} has no candidates`);
    routes[name] = { candidates };
    return candidates;
  };
  for (const name of Object.keys(rawRoutes)) expand(name, []);

  if (issues.length) throw new PolicyValidationError(issues);
  const compiled = Object.freeze({
    version: 1 as const,
    ...(raw.timezone ? { timezone: raw.timezone } : {}),
    accounts: Object.freeze(accounts), calendars: Object.freeze(calendars),
    schedules: Object.freeze(schedules), limits: Object.freeze(limits),
    offers: Object.freeze(offers), routes: Object.freeze(routes),
  });
  return Object.freeze({ ...compiled, policyRev: policyRevOf(compiled as any) });
}

/** Parse YAML text into a compiled policy. */
export function parsePolicy(yaml: string, capabilities?: PolicyCapabilities): CompiledPolicy {
  let raw: unknown;
  try {
    raw = YAML.parse(yaml);
  } catch (e) {
    throw new PolicyValidationError([{ path: '$', code: 'yaml', message: `invalid YAML: ${e instanceof Error ? e.message : String(e)}` }]);
  }
  if (!isObj(raw)) {
    throw new PolicyValidationError([{ path: '$', code: 'type', message: 'policy document must be a mapping' }]);
  }
  return validatePolicy(raw, capabilities);
}

/** Load and compile a policy file from disk. */
export function loadPolicy(path: string, capabilities?: PolicyCapabilities): CompiledPolicy {
  return parsePolicy(readFileSync(path, 'utf8'), capabilities);
}
