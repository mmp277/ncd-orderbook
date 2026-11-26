import client from 'prom-client';
import { Pool } from 'pg';
import { config } from './config';

export const registry = new client.Registry();
client.collectDefaultMetrics({ register: registry });

// A small dedicated pool so /metrics and /readyz keep answering while the main pool is
// saturated by a stampede.
export const sidePool = new Pool({
  connectionString: config.databaseUrl,
  max: 2,
  connectionTimeoutMillis: 2_000,
  statement_timeout: 5_000,
  application_name: 'ncd-orderbook-side',
});
sidePool.on('error', () => {});

// ---- In-process metrics (per instance; sum across instances with sum by (...)) ----

export const httpDuration = new client.Histogram({
  name: 'ncd_http_request_duration_seconds',
  help: 'HTTP request latency by route and status',
  labelNames: ['method', 'route', 'status'] as const,
  buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60],
  registers: [registry],
});

export const declinedTotal = new client.Counter({
  name: 'ncd_applications_declined_total',
  help: 'Applications not newly accepted, by reason (decline reasons plus idempotent_replay). Per instance.',
  labelNames: ['issue', 'reason'] as const,
  registers: [registry],
});

export const dbRetriesTotal = new client.Counter({
  name: 'ncd_db_retries_total',
  help: 'Statements retried after a deadlock/serialization failure (expected to stay 0)',
  labelNames: ['sqlstate'] as const,
  registers: [registry],
});

// ---- Database-derived metrics ----
// These are computed from the database at scrape time, never from in-process variables, so
// they cannot drift after a restart and every instance reports the same (global) value.

type Snapshot = {
  cats: { issue: string; code: string; quota: number; accepted: number }[];
  series: { issue: string; code: string; cap: number; accepted: number }[];
  apps: { issue: string; category: string; total: number; withdrawn: number }[];
  issues: { issue: string; open: boolean; last_seq: number }[];
};

let cached: { at: number; p: Promise<Snapshot | null> } | undefined;

function snapshot(): Promise<Snapshot | null> {
  const now = Date.now();
  if (cached && now - cached.at < 1000) return cached.p;
  const p = (async () => {
    try {
      // One statement => one consistent snapshot across all four result sets.
      const { rows } = await sidePool.query(`
        WITH recent AS (SELECT id, status, last_seq FROM issues ORDER BY created_at DESC LIMIT 50)
        SELECT
          (SELECT coalesce(json_agg(json_build_object('issue', c.issue_id, 'code', c.code,
                   'quota', c.quota_units, 'accepted', c.accepted_units)), '[]')
             FROM issue_categories c JOIN recent r ON r.id = c.issue_id) AS cats,
          (SELECT coalesce(json_agg(json_build_object('issue', s.issue_id, 'code', s.code,
                   'cap', s.cap_units, 'accepted', s.accepted_units)), '[]')
             FROM issue_series s JOIN recent r ON r.id = s.issue_id) AS series,
          (SELECT coalesce(json_agg(x), '[]') FROM (
              SELECT a.issue_id AS issue, a.category, count(*) AS total,
                     count(*) FILTER (WHERE a.status = 'withdrawn') AS withdrawn
                FROM applications a JOIN recent r ON r.id = a.issue_id
               GROUP BY a.issue_id, a.category) x) AS apps,
          (SELECT coalesce(json_agg(json_build_object('issue', id, 'open', status = 'open',
                   'last_seq', last_seq)), '[]') FROM recent) AS issues`);
      return rows[0] as Snapshot;
    } catch {
      return null;
    }
  })();
  cached = { at: now, p };
  return p;
}

const dbUp = new client.Gauge({
  name: 'ncd_metrics_db_up',
  help: '1 if the last scrape could read the database',
  registers: [registry],
  async collect() {
    this.set((await snapshot()) ? 1 : 0);
  },
});
void dbUp;

new client.Counter({
  name: 'ncd_applications_accepted_total',
  help: 'Applications ever accepted (each is one 201), by issue and category. From the database.',
  labelNames: ['issue', 'category'] as const,
  registers: [registry],
  async collect() {
    const s = await snapshot();
    this.reset();
    for (const a of s?.apps ?? []) this.inc({ issue: a.issue, category: a.category }, Number(a.total));
  },
});

new client.Counter({
  name: 'ncd_withdrawals_total',
  help: 'Successful withdrawals, by issue. From the database.',
  labelNames: ['issue'] as const,
  registers: [registry],
  async collect() {
    const s = await snapshot();
    this.reset();
    const byIssue = new Map<string, number>();
    for (const a of s?.apps ?? []) byIssue.set(a.issue, (byIssue.get(a.issue) ?? 0) + Number(a.withdrawn));
    for (const [issue, n] of byIssue) this.inc({ issue }, n);
  },
});

new client.Gauge({
  name: 'ncd_units_available',
  help: 'Units still available in a category (quota - accepted). From the database.',
  labelNames: ['issue', 'category'] as const,
  registers: [registry],
  async collect() {
    const s = await snapshot();
    this.reset();
    for (const c of s?.cats ?? []) this.set({ issue: c.issue, category: c.code }, c.quota - c.accepted);
  },
});

new client.Gauge({
  name: 'ncd_units_accepted',
  help: 'Units currently accepted in a category. From the database.',
  labelNames: ['issue', 'category'] as const,
  registers: [registry],
  async collect() {
    const s = await snapshot();
    this.reset();
    for (const c of s?.cats ?? []) this.set({ issue: c.issue, category: c.code }, c.accepted);
  },
});

new client.Gauge({
  name: 'ncd_units_quota',
  help: 'Category quota in units. From the database.',
  labelNames: ['issue', 'category'] as const,
  registers: [registry],
  async collect() {
    const s = await snapshot();
    this.reset();
    for (const c of s?.cats ?? []) this.set({ issue: c.issue, category: c.code }, c.quota);
  },
});

new client.Gauge({
  name: 'ncd_series_units_available',
  help: 'Units still available under a series cap (cap - accepted). From the database.',
  labelNames: ['issue', 'series'] as const,
  registers: [registry],
  async collect() {
    const s = await snapshot();
    this.reset();
    for (const x of s?.series ?? []) this.set({ issue: x.issue, series: x.code }, x.cap - x.accepted);
  },
});

new client.Gauge({
  name: 'ncd_issue_open',
  help: '1 while the issue is open, 0 after close. From the database.',
  labelNames: ['issue'] as const,
  registers: [registry],
  async collect() {
    const s = await snapshot();
    this.reset();
    for (const i of s?.issues ?? []) this.set({ issue: i.issue }, i.open ? 1 : 0);
  },
});

new client.Gauge({
  name: 'ncd_last_sequence_no',
  help: 'Last FCFS sequence number issued. From the database.',
  labelNames: ['issue'] as const,
  registers: [registry],
  async collect() {
    const s = await snapshot();
    this.reset();
    for (const i of s?.issues ?? []) this.set({ issue: i.issue }, Number(i.last_seq));
  },
});
