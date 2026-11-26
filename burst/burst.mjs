#!/usr/bin/env node
// One-command opening-minute burst against a live NCD order book.
//
//   node burst/burst.mjs <BASE_URL> [ADMIN_KEY]        (or ADMIN_KEY env var)
//
// Seeds clients (incl. shared-PAN pairs), creates an issue, runs targeted probes (50x same key,
// shared-PAN storm, body spoofing, foreign/parallel withdraws, close), then fires a Category IV
// stampede with same-key retries, opposite-order multi-series lines and a mid-burst close while
// polling GET /issues/{id}. Finally it verifies the correctness bar from the API alone and prints
// the outcome distribution, latency percentiles and per-category reconciliation.
//
// Tunables (env): CLIENTS=20000 CONCURRENCY=400 QUOTA_IV=20000 S1_CAP=1500 SHARED_PANS=40
//                 RETRY_PCT=10 CLOSE_AT=0.7 TIMEOUT_MS=120000
import http from 'node:http';
import https from 'node:https';
import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';

const BASE = (process.argv[2] || process.env.BASE_URL || '').replace(/\/+$/, '');
const ADMIN_KEY = process.argv[3] || process.env.ADMIN_KEY;
if (!BASE || !ADMIN_KEY) {
  console.error('usage: node burst/burst.mjs <BASE_URL> <ADMIN_KEY>   (or set ADMIN_KEY)');
  process.exit(2);
}
const env = (k, d) => (process.env[k] ? Number(process.env[k]) : d);
const CLIENTS = env('CLIENTS', 20000);
const CONCURRENCY = env('CONCURRENCY', 400);
const QUOTA_IV = env('QUOTA_IV', 20000);
const S1_CAP = env('S1_CAP', 1500);
const SHARED_PANS = env('SHARED_PANS', 40);
const RETRY_PCT = env('RETRY_PCT', 10);
const CLOSE_AT = env('CLOSE_AT', 0.7);
const TIMEOUT_MS = env('TIMEOUT_MS', 120000);

// ------------------------------------------------------------------ http
const url = new URL(BASE);
const lib = url.protocol === 'https:' ? https : http;
const agent = new lib.Agent({ keepAlive: true, maxSockets: CONCURRENCY + 20 });

function call(method, path, { headers = {}, body, admin = false, token } = {}) {
  return new Promise((resolve) => {
    const t0 = performance.now();
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const h = { accept: 'application/json', ...headers };
    if (payload !== undefined) h['content-type'] = 'application/json';
    if (admin) h['x-admin-key'] = ADMIN_KEY;
    if (token) h.authorization = `Bearer ${token}`;
    const req = lib.request(
      { method, hostname: url.hostname, port: url.port || undefined, path: url.pathname.replace(/\/$/, '') + path, headers: h, agent },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json;
          try { json = text ? JSON.parse(text) : undefined; } catch { json = undefined; }
          resolve({ status: res.statusCode, headers: res.headers, json, text, ms: performance.now() - t0, end: Date.now() });
        });
      },
    );
    req.setTimeout(TIMEOUT_MS, () => req.destroy(new Error('timeout')));
    req.on('error', (e) => resolve({ status: 0, error: e.message, ms: performance.now() - t0, end: Date.now() }));
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

async function runPool(items, n, fn) {
  let i = 0;
  const workers = Array.from({ length: Math.min(n, items.length) }, async () => {
    while (i < items.length) {
      const idx = i++;
      await fn(items[idx], idx);
    }
  });
  await Promise.all(workers);
}

const pct = (arr, p) => {
  if (arr.length === 0) return 0;
  const s = [...arr].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))];
};
const fmt = (ms) => `${ms.toFixed(1)} ms`;
const log = (...a) => console.log(...a);

// ------------------------------------------------------------------ checks
const checks = [];
function check(name, ok, detail = '') {
  checks.push({ name, ok: !!ok, detail });
  log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`);
}

// ------------------------------------------------------------------ seed data
const RUN = Date.now().toString(36).toUpperCase();
const LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
const panOffset = Math.floor(Math.random() * 5_000_000);
function panFor(i) {
  let n = panOffset + i;
  let s = '';
  for (let k = 0; k < 5; k++) { s = LETTERS[n % 26] + s; n = Math.floor(n / 26); }
  return `${s}${String(Math.floor(Math.random() * 10000)).padStart(4, '0')}${LETTERS[i % 26]}`;
}
const rnd = (a, b) => a + Math.floor(Math.random() * (b - a + 1));

async function waitReady() {
  const t0 = Date.now();
  for (;;) {
    const r = await call('GET', '/readyz');
    if (r.status === 200) return Date.now() - t0;
    if (Date.now() - t0 > 180000) throw new Error(`service not ready after 180s (last status ${r.status})`);
    await new Promise((res) => setTimeout(res, 2000));
  }
}

async function seedClients(list) {
  const chunks = [];
  for (let i = 0; i < list.length; i += 2000) chunks.push(list.slice(i, i + 2000));
  await runPool(chunks, 4, async (chunk) => {
    const r = await call('POST', '/clients', { admin: true, body: chunk });
    if (r.status !== 201) throw new Error(`bulk client create failed: ${r.status} ${r.text}`);
  });
  const tokens = new Map();
  await runPool(list, Math.min(CONCURRENCY, 200), async (c) => {
    for (let attempt = 0; attempt < 3; attempt++) {
      const r = await call('POST', '/auth/token', { admin: true, body: { client_code: c.client_code } });
      if (r.status === 200) { tokens.set(c.client_code, r.json.token); return; }
    }
    throw new Error(`token for ${c.client_code} failed`);
  });
  return tokens;
}

async function createIssue(name, quotaIV, s1Cap) {
  const r = await call('POST', '/issues', {
    admin: true,
    body: {
      name, face_value_paise: 100000, min_units: 10,
      series: [
        { code: 'S1', tenor_months: 24, coupon_bps: 910, frequency: 'annual', cap_units: s1Cap },
        { code: 'S2', tenor_months: 36, coupon_bps: 935, frequency: 'monthly', cap_units: 20000 },
        { code: 'S3', tenor_months: 60, coupon_bps: 975, frequency: 'annual', cap_units: 25000 },
      ],
      categories: [
        { code: 'I', quota_units: 5000 }, { code: 'II', quota_units: 5000 },
        { code: 'III', quota_units: 20000 }, { code: 'IV', quota_units: quotaIV, per_pan_limit_paise: 100000000 },
      ],
    },
  });
  if (r.status !== 201) throw new Error(`issue create failed: ${r.status} ${r.text}`);
  return r.json;
}

const applyReq = (issueId, token, lines, key, extra = {}) =>
  call('POST', `/issues/${issueId}/applications`, { token, headers: { 'idempotency-key': key }, body: { lines, ...extra } });
const withdrawReq = (appId, token) => call('POST', `/applications/${appId}/withdraw`, { token });
const issueState = async (id, reconcile = false) => (await call('GET', `/issues/${id}${reconcile ? '?reconcile=true' : ''}`)).json;
const catOf = (s, code) => s.categories.find((c) => c.code === code);

// ------------------------------------------------------------------ probes
async function probes(tok, p) {
  log('\n== Targeted probes (separate issue) ==');
  const issue = await createIssue(`PROBE-${RUN}`, 100000, 15000);

  // 4. 50 parallel requests with one key -> one application; same key + different body -> conflict.
  const key = randomUUID();
  const lines = [{ series: 'S1', units: 10 }, { series: 'S2', units: 20 }];
  const same = await Promise.all(Array.from({ length: 50 }, () => applyReq(issue.id, tok(p.idem), lines, key)));
  const ids = new Set(same.map((r) => r.json?.application_id));
  check('50 parallel same-key requests -> exactly one application',
    same.filter((r) => r.status === 201).length === 1 && same.filter((r) => r.status === 200).length === 49 && ids.size === 1,
    `201=${same.filter((r) => r.status === 201).length} 200=${same.filter((r) => r.status === 200).length} ids=${ids.size}`);
  check('replays carry Idempotent-Replay: true', same.filter((r) => r.status === 200).every((r) => r.headers['idempotent-replay'] === 'true'));
  const conflict = await applyReq(issue.id, tok(p.idem), [{ series: 'S1', units: 99 }], key);
  check('same key + different lines -> 409 idempotency_conflict', conflict.status === 409 && conflict.json?.reason === 'idempotency_conflict', `${conflict.status} ${conflict.json?.reason}`);

  // 5. One PAN, two client codes, 20 parallel Rs 1 lakh applications each.
  const lakh = [{ series: 'S2', units: 100 }];
  const panRes = await Promise.all([
    ...Array.from({ length: 20 }, () => applyReq(issue.id, tok(p.panA), lakh, randomUUID())),
    ...Array.from({ length: 20 }, () => applyReq(issue.id, tok(p.panB), lakh, randomUUID())),
  ]);
  const panAccepted = panRes.filter((r) => r.status === 201).reduce((a, r) => a + r.json.amount_paise, 0);
  check('shared PAN: at most Rs 10 lakh accepted across both client codes', panAccepted <= 100000000 && panAccepted > 0,
    `accepted Rs ${(panAccepted / 100).toLocaleString('en-IN')}, ${panRes.filter((r) => r.status === 201).length} apps`);
  check('shared PAN: excess declined as pan_limit_exceeded (no 5xx)',
    panRes.every((r) => r.status === 201 || (r.status === 409 && r.json?.reason === 'pan_limit_exceeded')));

  // 6. Body spoofing and foreign withdraw.
  const spoof = await applyReq(issue.id, tok(p.idem), [{ series: 'S3', units: 10 }], randomUUID(),
    { client_code: p.panA.client_code, pan: p.panA.pan, category: 'III' });
  check('body naming another client/PAN/category acts as the token client',
    spoof.status === 201 && spoof.json.client_code === p.idem.client_code && spoof.json.category === 'IV');
  const before = await issueState(issue.id);
  const foreign = await withdrawReq(spoof.json.application_id, tok(p.panA));
  const afterForeign = await issueState(issue.id);
  check("withdrawing someone else's application -> 404 and nothing changes",
    foreign.status === 404 && JSON.stringify(before.categories) === JSON.stringify(afterForeign.categories), `status ${foreign.status}`);

  // 7. 10 parallel withdraws of one application.
  const w = await Promise.all(Array.from({ length: 10 }, () => withdrawReq(spoof.json.application_id, tok(p.idem))));
  const afterW = await issueState(issue.id, true);
  check('10 parallel withdraws -> exactly one success', w.filter((r) => r.status === 200).length === 1,
    `200=${w.filter((r) => r.status === 200).length} 409=${w.filter((r) => r.status === 409).length}`);
  check('after withdraw: available <= quota and reconciliation holds',
    afterW.categories.every((c) => c.available_units <= c.quota_units) && afterW.reconciliation.ok);

  // Close, then apply/withdraw must be issue_closed.
  await call('POST', `/issues/${issue.id}/close`, { admin: true });
  const lateApply = await applyReq(issue.id, tok(p.idem), [{ series: 'S3', units: 10 }], randomUUID());
  const lateW = await withdrawReq([...ids][0], tok(p.idem));
  check('after close: apply -> 409 issue_closed', lateApply.status === 409 && lateApply.json?.reason === 'issue_closed');
  check('after close: withdraw -> 409 issue_closed', lateW.status === 409 && lateW.json?.reason === 'issue_closed');
}

// ------------------------------------------------------------------ main burst
async function main() {
  log(`NCD burst  run=${RUN}  target=${BASE}`);
  log(`clients=${CLIENTS} concurrency=${CONCURRENCY} quotaIV=${QUOTA_IV} S1cap=${S1_CAP} sharedPANs=${SHARED_PANS} retries=${RETRY_PCT}% closeAt=${CLOSE_AT * 100}%`);
  const readyMs = await waitReady();
  log(`service ready (waited ${(readyMs / 1000).toFixed(1)}s)`);

  // Seed: CLIENTS burst clients (the first 2*SHARED_PANS are PAN pairs) + 3 probe clients.
  const clients = [];
  for (let i = 0; i < CLIENTS; i++) {
    const shared = i < 2 * SHARED_PANS;
    const pan = shared && i % 2 === 1 ? clients[i - 1].pan : panFor(i);
    clients.push({ client_code: `B${RUN}${i}`, pan, category: 'IV', shared });
  }
  const probe = {
    idem: { client_code: `P${RUN}I`, pan: panFor(CLIENTS + 1), category: 'IV' },
    panA: { client_code: `P${RUN}A`, pan: panFor(CLIENTS + 2), category: 'IV' },
  };
  probe.panB = { client_code: `P${RUN}B`, pan: probe.panA.pan, category: 'IV' };

  log('\n== Seeding ==');
  let t0 = Date.now();
  const all = [...clients, probe.idem, probe.panA, probe.panB].map(({ client_code, pan, category }) => ({ client_code, pan, category }));
  const tokens = await seedClients(all);
  log(`seeded ${all.length} clients + tokens in ${((Date.now() - t0) / 1000).toFixed(1)}s (${SHARED_PANS} PANs shared by 2 client codes)`);
  const tok = (c) => tokens.get(c.client_code);

  await probes(tok, probe);

  // Build the stampede.
  const issue = await createIssue(`BURST-${RUN}`, QUOTA_IV, S1_CAP);
  log(`\n== Burst on issue ${issue.id} ==`);
  const requests = clients.map((c, i) => {
    let lines;
    if (c.shared) lines = [{ series: 'S2', units: 600 }]; // two codes x Rs 6 lakh on one PAN -> must cap at Rs 10 lakh
    else if (i % 5 < 2) lines = [{ series: 'S1', units: rnd(4, 12) }, { series: 'S2', units: rnd(4, 12) }, { series: 'S3', units: rnd(4, 12) }];
    else lines = [{ series: 'S2', units: rnd(5, 30) }, { series: 'S3', units: rnd(5, 30) }];
    if (i % 2) lines.reverse(); // half S1+S2+S3, half S3+S2+S1: same rows, opposite order
    return { client: c, lines, key: randomUUID(), retry: false };
  });
  const retries = requests.filter(() => Math.random() * 100 < RETRY_PCT).map((r) => ({ ...r, retry: true }));
  const queue = [...requests, ...retries].sort(() => Math.random() - 0.5);
  const closeAfter = Math.floor(queue.length * CLOSE_AT);
  log(`requests=${queue.length} (incl. ${retries.length} same-key retries), close after ${closeAfter} dispatched`);

  // Poll GET /issues/{id} during the burst and check the invariant on every response.
  let polling = true;
  const poll = { n: 0, violations: [], errors: 0 };
  const poller = (async () => {
    while (polling) {
      const r = await call('GET', `/issues/${issue.id}`);
      if (r.status !== 200) poll.errors++;
      else {
        poll.n++;
        for (const c of r.json.categories) {
          if (c.available_units + c.accepted_units !== c.quota_units || c.accepted_units > c.quota_units) poll.violations.push({ cat: c.code, ...c });
        }
        for (const s of r.json.series) {
          if (s.available_units + s.accepted_units !== s.cap_units || s.accepted_units > s.cap_units) poll.violations.push({ series: s.code, ...s });
        }
      }
      await new Promise((res) => setTimeout(res, 250));
    }
  })();

  let dispatched = 0;
  let closeInfo = null;
  let closePromise = null;
  const results = new Array(queue.length);
  const burstStart = Date.now();
  await runPool(queue, CONCURRENCY, async (q, idx) => {
    dispatched++;
    if (dispatched === closeAfter && !closePromise) {
      closePromise = (async () => {
        const sent = Date.now();
        const r = await call('POST', `/issues/${issue.id}/close`, { admin: true });
        closeInfo = { sent, returned: r.end, status: r.status, last_sequence_no: r.json?.last_sequence_no, closed_at: r.json?.closed_at };
      })();
    }
    const sentAt = Date.now();
    const r = await applyReq(issue.id, tok(q.client), q.lines, q.key);
    results[idx] = { q, sentAt, r };
  });
  await closePromise;
  const burstMs = Date.now() - burstStart;
  polling = false;
  await poller;

  // ------------------------------------------------------------------ report
  const outcomes = {};
  for (const { r } of results) {
    const k = r.status === 0 ? `network:${r.error}` : r.status >= 500 ? `5xx:${r.status}` : r.status === 201 ? 'accepted (201)'
      : r.status === 200 ? 'idempotent_replay (200)' : `${r.status} ${r.json?.reason ?? ''}`.trim();
    outcomes[k] = (outcomes[k] || 0) + 1;
  }
  const lat = results.map((x) => x.r.ms);
  log(`\nburst finished in ${(burstMs / 1000).toFixed(1)}s  (~${Math.round(queue.length / (burstMs / 1000))} req/s)`);
  log('\nOutcome distribution:');
  for (const [k, v] of Object.entries(outcomes).sort((a, b) => b[1] - a[1])) log(`  ${k.padEnd(34)} ${v}`);
  log(`\nLatency (apply): p50 ${fmt(pct(lat, 50))}  p95 ${fmt(pct(lat, 95))}  p99 ${fmt(pct(lat, 99))}  max ${fmt(Math.max(...lat))}`);
  log(`Close: returned ${closeInfo?.status} last_sequence_no=${closeInfo?.last_sequence_no} closed_at=${closeInfo?.closed_at}`);
  log(`Polled GET /issues/{id} ${poll.n} times during the burst (${poll.errors} poll errors)`);

  const final = await issueState(issue.id, true);
  const listRes = await call('GET', `/issues/${issue.id}/applications`, { admin: true });
  const apps = listRes.json.applications;

  log('\nFinal reconciliation:');
  log('  scope        quota/cap  accepted  available  sum(lines)  ok');
  for (const c of final.reconciliation.checks) {
    const src = c.scope.startsWith('category') ? catOf(final, c.scope.split(' ')[1]) : final.series.find((s) => s.code === c.scope.split(' ')[1]);
    const cap = src.quota_units ?? src.cap_units;
    log(`  ${c.scope.padEnd(12)} ${String(cap).padStart(9)} ${String(src.accepted_units).padStart(9)} ${String(src.available_units).padStart(10)} ${String(c.sum_of_accepted_lines).padStart(11)}  ${c.ok ? 'yes' : 'NO'}`);
  }

  log('\n== Correctness bar ==');
  const ok201 = results.filter((x) => x.r.status === 201);
  const iv = catOf(final, 'IV');
  // 1. No over-allotment + leftover smaller than the smallest declined request (all-or-nothing rule).
  check('1. no over-allotment (every category and series)',
    final.categories.every((c) => c.accepted_units <= c.quota_units) && final.series.every((s) => s.accepted_units <= s.cap_units));
  const exhaustedAsks = results.filter((x) => x.r.status === 409 && x.r.json?.reason === 'category_exhausted')
    .map((x) => x.q.lines.reduce((a, l) => a + l.units, 0));
  if (exhaustedAsks.length) {
    check('1. sold-out leftover < smallest category_exhausted request', iv.available_units < Math.min(...exhaustedAsks),
      `left ${iv.available_units}, smallest declined ${Math.min(...exhaustedAsks)}`);
  }
  // 2. Zero 5xx / transport errors.
  const fivexx = results.filter((x) => x.r.status >= 500 || x.r.status === 0).length;
  check('2. zero 5xx / timeouts across the burst', fivexx === 0, `${fivexx} bad`);
  // 3. Reconciliation during and after.
  check('3. invariant held on every poll during the burst', poll.violations.length === 0 && poll.n > 0, `${poll.n} polls, ${poll.violations.length} violations`);
  check('3. final reconciliation (available+accepted==quota, sum(lines)==accepted)', final.reconciliation.ok);
  // 4. Same-key retries moved nothing.
  const byKey = new Map();
  for (const x of results) {
    if (x.r.status === 201 || x.r.status === 200) {
      if (!byKey.has(x.q.key)) byKey.set(x.q.key, new Set());
      byKey.get(x.q.key).add(x.r.json.application_id);
    }
  }
  const keyCreates = new Map();
  for (const x of ok201) keyCreates.set(x.q.key, (keyCreates.get(x.q.key) || 0) + 1);
  check('4. each idempotency key produced at most one application',
    [...byKey.values()].every((s) => s.size === 1) && [...keyCreates.values()].every((n) => n === 1));
  // 5. Shared PANs never above Rs 10 lakh.
  const panOf = new Map(clients.map((c) => [c.client_code, c.pan]));
  const panSum = new Map();
  for (const a of apps.filter((a) => a.status === 'accepted')) {
    const pan = panOf.get(a.client_code);
    panSum.set(pan, (panSum.get(pan) || 0) + a.amount_paise);
  }
  check('5. no PAN above Rs 10 lakh (incl. 40 shared PANs)', [...panSum.values()].every((v) => v <= 100000000),
    `max Rs ${(Math.max(0, ...panSum.values()) / 100).toLocaleString('en-IN')}`);
  // 8. Close is a hard line.
  const closedAt = new Date(closeInfo.closed_at).getTime();
  check('8. no application committed after close', apps.every((a) => new Date(a.accepted_at).getTime() <= closedAt));
  check('8. no sequence_no issued after close', apps.every((a) => a.sequence_no <= closeInfo.last_sequence_no) && final.last_sequence_no === closeInfo.last_sequence_no,
    `last seq at close ${closeInfo.last_sequence_no}, final ${final.last_sequence_no}`);
  const afterClose = results.filter((x) => x.sentAt > closeInfo.returned);
  check('8. every request sent after close returned was declined issue_closed or replayed',
    afterClose.every((x) => (x.r.status === 409 && x.r.json?.reason === 'issue_closed') || x.r.status === 200), `${afterClose.length} late requests`);
  // 9. FCFS order.
  const seqs = apps.map((a) => a.sequence_no);
  let ordered = true;
  for (let i = 1; i < apps.length; i++) if (new Date(apps[i].accepted_at) < new Date(apps[i - 1].accepted_at)) ordered = false;
  check('9. sequence numbers unique and in commit order', new Set(seqs).size === seqs.length && ordered);
  // 10. Multi-series: every accepted app has all its lines, nothing half-applied.
  const sentLines = new Map(ok201.map((x) => [x.r.json.application_id, x.q.lines]));
  const whole = apps.every((a) => {
    const sent = sentLines.get(a.application_id);
    return sent && JSON.stringify(a.lines) === JSON.stringify(sent);
  });
  check('10. every accepted application has exactly the lines it asked for', whole && apps.length === ok201.length,
    `${apps.length} in book, ${ok201.length} x 201 observed`);
  const s1Out = results.filter((x) => x.r.json?.reason === 'series_exhausted' && x.r.json?.series === 'S1').length;
  log(`        info: ${s1Out} requests declined series_exhausted(S1) while category IV still had room`);

  // Metrics reconcile with the API and with what we observed.
  await new Promise((res) => setTimeout(res, 1200));
  const metrics = (await call('GET', '/metrics')).text;
  const metric = (name, labels) => {
    const sel = Object.entries(labels).map(([k, v]) => `${k}="${v}"`).join(',');
    const m = metrics.match(new RegExp(`^${name}\\{${sel}\\} (\\S+)$`, 'm'));
    return m ? Number(m[1]) : undefined;
  };
  check('metrics: ncd_applications_accepted_total == 201s observed', metric('ncd_applications_accepted_total', { issue: issue.id, category: 'IV' }) === ok201.length,
    `metric ${metric('ncd_applications_accepted_total', { issue: issue.id, category: 'IV' })}, observed ${ok201.length}`);
  check('metrics: ncd_units_available == GET /issues/{id}', final.categories.every((c) => metric('ncd_units_available', { issue: issue.id, category: c.code }) === c.available_units)
    && final.series.every((s) => metric('ncd_series_units_available', { issue: issue.id, series: s.code }) === s.available_units));
  const observedDeclines = {};
  for (const x of results) {
    const reason = x.r.status === 200 ? 'idempotent_replay' : x.r.status === 409 ? x.r.json?.reason : null;
    if (reason) observedDeclines[reason] = (observedDeclines[reason] || 0) + 1;
  }
  const declineMatch = Object.entries(observedDeclines).every(([reason, n]) => metric('ncd_applications_declined_total', { issue: issue.id, reason }) === n);
  check('metrics: ncd_applications_declined_total{reason} == observed (single instance)', declineMatch,
    Object.entries(observedDeclines).map(([k, v]) => `${k}=${v}/${metric('ncd_applications_declined_total', { issue: issue.id, reason: k })}`).join(' '));

  const failed = checks.filter((c) => !c.ok);
  log(`\n${failed.length === 0 ? 'ALL CHECKS PASSED' : `${failed.length} CHECK(S) FAILED`}  (${checks.length} checks)`);
  const report = `burst-report-${RUN}.json`;
  writeFileSync(report, JSON.stringify({ run: RUN, base: BASE, issue: issue.id, outcomes, latency: { p50: pct(lat, 50), p95: pct(lat, 95), p99: pct(lat, 99) }, close: closeInfo, polls: poll.n, final, checks }, null, 2));
  log(`report written to ${report}`);
  agent.destroy();
  process.exit(failed.length === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error('burst aborted:', e.message);
  process.exit(2);
});
