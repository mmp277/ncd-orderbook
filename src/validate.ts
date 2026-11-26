import { createHash } from 'node:crypto';

export class Invalid extends Error {
  constructor(public reason: string, message: string) {
    super(message);
  }
}

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const PAN_RE = /^[A-Z]{5}[0-9]{4}[A-Z]$/;
const CLIENT_CODE_RE = /^[A-Za-z0-9_-]{1,32}$/;
const SERIES_RE = /^[A-Za-z0-9_-]{1,16}$/;
export const CATEGORIES = ['I', 'II', 'III', 'IV'] as const;
const MAX_UNITS = 10_000_000;

export function maskPan(pan: string): string {
  return pan.length === 10 ? `${pan.slice(0, 3)}XXXX${pan.slice(7)}` : 'XXXXXXXXXX';
}

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function posInt(v: unknown, field: string, allowZero = false, max = 1_000_000_000): number {
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < (allowZero ? 0 : 1) || v > max) {
    throw new Invalid('invalid_field', `${field} must be a ${allowZero ? 'non-negative' : 'positive'} integer`);
  }
  return v;
}

export type ClientInput = { client_code: string; pan: string; category: string };

export function parseClient(body: unknown): ClientInput {
  if (!isObj(body)) throw new Invalid('invalid_body', 'body must be an object');
  const { client_code, pan, category } = body;
  if (typeof client_code !== 'string' || !CLIENT_CODE_RE.test(client_code)) {
    throw new Invalid('invalid_client_code', 'client_code must be 1-32 chars of [A-Za-z0-9_-]');
  }
  if (typeof pan !== 'string' || !PAN_RE.test(pan.toUpperCase())) {
    throw new Invalid('invalid_pan', 'pan must look like ABCDE1234F');
  }
  if (typeof category !== 'string' || !(CATEGORIES as readonly string[]).includes(category)) {
    throw new Invalid('invalid_category', 'category must be one of I, II, III, IV');
  }
  return { client_code, pan: pan.toUpperCase(), category };
}

export type IssueInput = {
  name: string;
  face_value_paise: number;
  min_units: number;
  series: { code: string; tenor_months: number; coupon_bps: number; frequency: string; cap_units: number }[];
  categories: { code: string; quota_units: number; per_pan_limit_paise: number | null }[];
};

export function parseIssue(body: unknown): IssueInput {
  if (!isObj(body)) throw new Invalid('invalid_body', 'body must be an object');
  if (typeof body.name !== 'string' || body.name.length < 1 || body.name.length > 200) {
    throw new Invalid('invalid_name', 'name is required');
  }
  const face = body.face_value_paise === undefined ? 100000 : posInt(body.face_value_paise, 'face_value_paise', false, 1e12);
  const minUnits = body.min_units === undefined ? 10 : posInt(body.min_units, 'min_units');
  if (!Array.isArray(body.series) || body.series.length === 0 || body.series.length > 50) {
    throw new Invalid('invalid_series', 'series must be a non-empty array');
  }
  if (!Array.isArray(body.categories) || body.categories.length === 0) {
    throw new Invalid('invalid_categories', 'categories must be a non-empty array');
  }
  const seen = new Set<string>();
  const series = body.series.map((s: unknown) => {
    if (!isObj(s) || typeof s.code !== 'string' || !SERIES_RE.test(s.code)) {
      throw new Invalid('invalid_series', 'each series needs a code');
    }
    if (seen.has(s.code)) throw new Invalid('duplicate_series', `series ${s.code} listed twice`);
    seen.add(s.code);
    return {
      code: s.code,
      tenor_months: posInt(s.tenor_months, 'tenor_months'),
      coupon_bps: posInt(s.coupon_bps, 'coupon_bps', true),
      frequency: typeof s.frequency === 'string' && s.frequency.length <= 32 ? s.frequency : 'annual',
      cap_units: posInt(s.cap_units, 'cap_units', true),
    };
  });
  const seenCat = new Set<string>();
  const categories = body.categories.map((c: unknown) => {
    if (!isObj(c) || typeof c.code !== 'string' || !(CATEGORIES as readonly string[]).includes(c.code)) {
      throw new Invalid('invalid_category', 'category code must be one of I, II, III, IV');
    }
    if (seenCat.has(c.code)) throw new Invalid('duplicate_category', `category ${c.code} listed twice`);
    seenCat.add(c.code);
    const limit =
      c.per_pan_limit_paise === undefined || c.per_pan_limit_paise === null
        ? null
        : posInt(c.per_pan_limit_paise, 'per_pan_limit_paise', false, 1e15);
    return { code: c.code, quota_units: posInt(c.quota_units, 'quota_units', true), per_pan_limit_paise: limit };
  });
  return { name: body.name, face_value_paise: face, min_units: minUnits, series, categories };
}

export type Lines = { series: string[]; units: number[]; hash: string };

/**
 * Parses application lines. Only `lines` is read; any client_code / pan / category in the body
 * is ignored by construction. The hash is over the canonical (sorted) lines, so the same
 * request with lines in a different order is the same request.
 */
export function parseLines(body: unknown): Lines {
  if (!isObj(body) || !Array.isArray(body.lines) || body.lines.length === 0 || body.lines.length > 50) {
    throw new Invalid('invalid_lines', 'lines must be a non-empty array');
  }
  const series: string[] = [];
  const units: number[] = [];
  const seen = new Set<string>();
  for (const l of body.lines) {
    if (!isObj(l) || typeof l.series !== 'string' || !SERIES_RE.test(l.series)) {
      throw new Invalid('invalid_series', 'each line needs a series code');
    }
    if (seen.has(l.series)) throw new Invalid('duplicate_series', `series ${l.series} appears twice`);
    seen.add(l.series);
    if (typeof l.units !== 'number' || !Number.isSafeInteger(l.units) || l.units <= 0 || l.units > MAX_UNITS) {
      throw new Invalid('invalid_units', 'units must be a positive integer');
    }
    series.push(l.series);
    units.push(l.units);
  }
  const canonical = series
    .map((s, i) => [s, units[i]] as const)
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const hash = createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
  return { series, units, hash };
}
