import { randomUUID } from 'node:crypto';
import { buildApp } from '../src/app';
import { migrate } from '../src/migrate';
import { config } from '../src/config';

export const app = buildApp({ migrated: true });
const ADMIN = { 'x-admin-key': config.adminKey };

export async function setup() {
  await migrate(() => {});
  await app.ready();
}

let panCounter = Math.floor(Math.random() * 9000);
export function newPan(): string {
  const letters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
  const r = () => letters[Math.floor(Math.random() * 26)];
  panCounter = (panCounter + 1) % 10000;
  return `${r()}${r()}${r()}${r()}${r()}${String(panCounter).padStart(4, '0')}${r()}`;
}

export async function createClient(category = 'IV', pan = newPan()): Promise<{ code: string; pan: string; token: string }> {
  const code = `T${randomUUID().replace(/-/g, '').slice(0, 20)}`;
  const c = await app.inject({ method: 'POST', url: '/clients', headers: ADMIN, payload: { client_code: code, pan, category } });
  if (c.statusCode !== 201) throw new Error(`client create ${c.statusCode} ${c.body}`);
  const t = await app.inject({ method: 'POST', url: '/auth/token', headers: ADMIN, payload: { client_code: code } });
  return { code, pan, token: t.json().token };
}

export async function createIssue(opts: { quotaIV?: number; caps?: [number, number, number]; minUnits?: number } = {}) {
  const [s1, s2, s3] = opts.caps ?? [15000, 20000, 25000];
  const res = await app.inject({
    method: 'POST',
    url: '/issues',
    headers: ADMIN,
    payload: {
      name: `TEST-${randomUUID().slice(0, 8)}`,
      face_value_paise: 100000,
      min_units: opts.minUnits ?? 10,
      series: [
        { code: 'S1', tenor_months: 24, coupon_bps: 910, frequency: 'annual', cap_units: s1 },
        { code: 'S2', tenor_months: 36, coupon_bps: 935, frequency: 'monthly', cap_units: s2 },
        { code: 'S3', tenor_months: 60, coupon_bps: 975, frequency: 'annual', cap_units: s3 },
      ],
      categories: [
        { code: 'I', quota_units: 5000 },
        { code: 'II', quota_units: 5000 },
        { code: 'III', quota_units: 20000 },
        { code: 'IV', quota_units: opts.quotaIV ?? 20000, per_pan_limit_paise: 100000000 },
      ],
    },
  });
  if (res.statusCode !== 201) throw new Error(`issue create ${res.statusCode} ${res.body}`);
  return res.json() as { id: string };
}

export function apply(issueId: string, token: string, lines: { series: string; units: number }[], key = randomUUID(), extra: object = {}) {
  return app.inject({
    method: 'POST',
    url: `/issues/${issueId}/applications`,
    headers: { authorization: `Bearer ${token}`, 'idempotency-key': key },
    payload: { lines, ...extra },
  });
}

export function withdraw(appId: string, token: string) {
  return app.inject({
    method: 'POST',
    url: `/applications/${appId}/withdraw`,
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    payload: '',
  });
}

export function close(issueId: string) {
  return app.inject({ method: 'POST', url: `/issues/${issueId}/close`, headers: ADMIN });
}

export async function state(issueId: string, reconcile = true) {
  const r = await app.inject({ method: 'GET', url: `/issues/${issueId}?reconcile=${reconcile}` });
  return r.json() as any;
}

export async function listApps(issueId: string) {
  const r = await app.inject({ method: 'GET', url: `/issues/${issueId}/applications`, headers: ADMIN });
  return r.json().applications as any[];
}

export function cat(s: any, code: string) {
  return s.categories.find((c: any) => c.code === code);
}
