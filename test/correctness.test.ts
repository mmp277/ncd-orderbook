import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { pool } from '../src/db';
import { sidePool } from '../src/metrics';
import { app, apply, cat, close, createClient, createIssue, listApps, setup, state, withdraw } from './helpers';

before(setup);
after(async () => {
  await app.close();
  await pool.end();
  await sidePool.end();
});

describe('apply: shape and validation', () => {
  test('accepted application returns 201 with token-derived identity and masked PAN', async () => {
    const issue = await createIssue();
    const c = await createClient('IV');
    const r = await apply(issue.id, c.token, [{ series: 'S1', units: 20 }, { series: 'S2', units: 30 }]);
    assert.equal(r.statusCode, 201, r.body);
    const b = r.json();
    assert.equal(b.client_code, c.code);
    assert.equal(b.category, 'IV');
    assert.equal(b.pan_masked, `${c.pan.slice(0, 3)}XXXX${c.pan.slice(7)}`);
    assert.equal(b.total_units, 50);
    assert.equal(b.amount_paise, 5000000);
    assert.equal(b.status, 'accepted');
    assert.deepEqual(b.lines, [{ series: 'S1', units: 20 }, { series: 'S2', units: 30 }]);
    assert.ok(Number.isInteger(b.sequence_no));
    assert.equal(r.headers['x-request-id'] !== undefined, true);
  });

  test('malformed input is 422, bad auth is 401', async () => {
    const issue = await createIssue();
    const c = await createClient('IV');
    const cases: [any[], string][] = [
      [[{ series: 'S1', units: 5 }], 'below_min_units'],
      [[{ series: 'S9', units: 20 }], 'unknown_series'],
      [[{ series: 'S1', units: -20 }], 'invalid_units'],
      [[{ series: 'S1', units: 10 }, { series: 'S1', units: 10 }], 'duplicate_series'],
      [[{ series: 'S1', units: 10.5 }], 'invalid_units'],
    ];
    for (const [lines, reason] of cases) {
      const r = await apply(issue.id, c.token, lines);
      assert.equal(r.statusCode, 422, `${reason}: ${r.body}`);
      assert.equal(r.json().reason, reason);
    }
    const noKey = await app.inject({
      method: 'POST', url: `/issues/${issue.id}/applications`,
      headers: { authorization: `Bearer ${c.token}` }, payload: { lines: [{ series: 'S1', units: 10 }] },
    });
    assert.equal(noKey.statusCode, 422);
    assert.equal((await apply(issue.id, 'garbage', [{ series: 'S1', units: 10 }])).statusCode, 401);
    const noTok = await app.inject({ method: 'POST', url: `/issues/${issue.id}/applications`, payload: { lines: [] } });
    assert.equal(noTok.statusCode, 401);
    assert.equal((await apply(randomUUID(), c.token, [{ series: 'S1', units: 10 }])).statusCode, 404);
    assert.equal((await apply('not-a-uuid', c.token, [{ series: 'S1', units: 10 }])).statusCode, 404);
  });

  test('a single Category IV application above Rs 10 lakh is declined pan_limit_exceeded', async () => {
    const issue = await createIssue();
    const c = await createClient('IV');
    const r = await apply(issue.id, c.token, [{ series: 'S1', units: 1001 }]);
    assert.equal(r.statusCode, 409);
    assert.equal(r.json().reason, 'pan_limit_exceeded');
  });
});

describe('correctness bar', () => {
  test('1/3/9. hot counter: no over-allotment, no lost units, FCFS sequence follows commit order', async () => {
    const issue = await createIssue({ quotaIV: 1000 });
    const clients = await Promise.all(Array.from({ length: 150 }, () => createClient('IV')));
    const asks = clients.map((_, i) => 10 + (i % 4) * 10); // 10..40 units
    const res = await Promise.all(clients.map((c, i) => apply(issue.id, c.token, [{ series: 'S2', units: asks[i] }])));
    assert.equal(res.filter((r) => r.statusCode >= 500).length, 0);
    const accepted = res.filter((r) => r.statusCode === 201).map((r) => r.json());
    const declinedAsks = res
      .map((r, i) => ({ r, ask: asks[i] }))
      .filter(({ r }) => r.statusCode === 409 && r.json().reason === 'category_exhausted')
      .map(({ ask }) => ask);
    const s = await state(issue.id);
    const iv = cat(s, 'IV');
    const sumAccepted = accepted.reduce((a, b) => a + b.total_units, 0);
    assert.ok(iv.accepted_units <= iv.quota_units);
    assert.equal(iv.accepted_units, sumAccepted);
    assert.equal(iv.available_units + iv.accepted_units, iv.quota_units);
    assert.ok(declinedAsks.length > 0, 'demand exceeded quota');
    assert.ok(iv.available_units < Math.min(...declinedAsks), 'leftover smaller than the smallest declined request');
    assert.equal(s.reconciliation.ok, true, JSON.stringify(s.reconciliation));

    const apps = await listApps(issue.id);
    const seqs = apps.map((a) => a.sequence_no);
    assert.equal(new Set(seqs).size, seqs.length, 'sequence numbers unique');
    for (let i = 1; i < apps.length; i++) {
      assert.ok(new Date(apps[i].accepted_at) >= new Date(apps[i - 1].accepted_at), 'seq order == commit order');
    }
  });

  test('4. idempotency: 50 parallel same-key requests create one application; different body conflicts', async () => {
    const issue = await createIssue();
    const c = await createClient('IV');
    const key = randomUUID();
    const lines = [{ series: 'S1', units: 10 }, { series: 'S3', units: 15 }];
    const res = await Promise.all(Array.from({ length: 50 }, () => apply(issue.id, c.token, lines, key)));
    assert.equal(res.filter((r) => r.statusCode === 201).length, 1);
    const replays = res.filter((r) => r.statusCode === 200);
    assert.equal(replays.length, 49);
    assert.ok(replays.every((r) => r.headers['idempotent-replay'] === 'true'));
    assert.equal(new Set(res.map((r) => r.json().application_id)).size, 1);
    assert.equal(cat(await state(issue.id), 'IV').accepted_units, 25);
    // Same lines in a different order is the same request.
    const reordered = await apply(issue.id, c.token, [...lines].reverse(), key);
    assert.equal(reordered.statusCode, 200);
    const conflict = await apply(issue.id, c.token, [{ series: 'S1', units: 11 }], key);
    assert.equal(conflict.statusCode, 409);
    assert.equal(conflict.json().reason, 'idempotency_conflict');
    assert.equal(cat(await state(issue.id), 'IV').accepted_units, 25);
  });

  test('5. PAN limit holds across two client codes sharing a PAN under concurrency', async () => {
    const issue = await createIssue();
    const a = await createClient('IV');
    const b = await createClient('IV', a.pan);
    const one = [{ series: 'S2', units: 100 }]; // Rs 1 lakh
    const res = await Promise.all([
      ...Array.from({ length: 20 }, () => apply(issue.id, a.token, one)),
      ...Array.from({ length: 20 }, () => apply(issue.id, b.token, one)),
    ]);
    assert.equal(res.filter((r) => r.statusCode >= 500).length, 0);
    const ok = res.filter((r) => r.statusCode === 201);
    assert.equal(ok.length, 10, 'exactly Rs 10 lakh accepted');
    assert.ok(res.filter((r) => r.statusCode === 409).every((r) => r.json().reason === 'pan_limit_exceeded'));
    // Withdrawing releases PAN headroom.
    const w = await withdraw(ok[0].json().application_id, ok[0].json().client_code === a.code ? a.token : b.token);
    assert.equal(w.statusCode, 200);
    assert.equal((await apply(issue.id, b.token, one)).statusCode, 201);
  });

  test('6. identity is token-derived; foreign withdraw is 404 and changes nothing', async () => {
    const issue = await createIssue();
    const me = await createClient('IV');
    const other = await createClient('III');
    const r = await apply(issue.id, me.token, [{ series: 'S1', units: 10 }], randomUUID(), {
      client_code: other.code, pan: other.pan, category: 'III',
    });
    assert.equal(r.statusCode, 201);
    assert.equal(r.json().client_code, me.code);
    assert.equal(r.json().category, 'IV');
    const before = await state(issue.id);
    const foreign = await withdraw(r.json().application_id, other.token);
    assert.equal(foreign.statusCode, 404);
    assert.deepEqual((await state(issue.id)).categories, before.categories);
    assert.equal((await withdraw(randomUUID(), me.token)).statusCode, 404);
  });

  test('7. withdraw is exactly-once under 10 parallel attempts', async () => {
    const issue = await createIssue({ quotaIV: 100 });
    const c = await createClient('IV');
    const r = await apply(issue.id, c.token, [{ series: 'S1', units: 40 }, { series: 'S2', units: 20 }]);
    const id = r.json().application_id;
    const res = await Promise.all(Array.from({ length: 10 }, () => withdraw(id, c.token)));
    assert.equal(res.filter((x) => x.statusCode === 200).length, 1);
    assert.ok(res.filter((x) => x.statusCode === 409).every((x) => x.json().reason === 'already_withdrawn'));
    const s = await state(issue.id);
    assert.equal(cat(s, 'IV').available_units, 100);
    assert.equal(cat(s, 'IV').accepted_units, 0);
    assert.ok(s.series.every((x: any) => x.accepted_units === 0));
    assert.equal(s.reconciliation.ok, true);
  });

  test('8. close is a hard line: nothing commits or gets a sequence number after close returns', async () => {
    const issue = await createIssue({ quotaIV: 100000 });
    const clients = await Promise.all(Array.from({ length: 120 }, () => createClient('IV')));
    const pending = clients.map((c) => apply(issue.id, c.token, [{ series: 'S3', units: 10 }]));
    await new Promise((r) => setTimeout(r, 15));
    const closeRes = await close(issue.id);
    const closedAt = new Date(closeRes.json().closed_at);
    const lastSeqAtClose = closeRes.json().last_sequence_no;
    const res = await Promise.all(pending);
    assert.equal(res.filter((r) => r.statusCode >= 500).length, 0);
    const apps = await listApps(issue.id);
    assert.ok(apps.every((a) => new Date(a.accepted_at) <= closedAt));
    assert.ok(apps.every((a) => a.sequence_no <= lastSeqAtClose));
    const late = await apply(issue.id, clients[0].token, [{ series: 'S3', units: 10 }]);
    assert.equal(late.statusCode, 409);
    assert.equal(late.json().reason, 'issue_closed');
    if (apps[0]) {
      const owner = clients.find((c) => c.code === apps[0].client_code)!;
      const w = await withdraw(apps[0].application_id, owner.token);
      assert.equal(w.statusCode, 409);
      assert.equal(w.json().reason, 'issue_closed');
    }
    assert.equal((await state(issue.id)).last_sequence_no, lastSeqAtClose);
  });

  test('10. multi-series storm in opposite orders: no deadlock, no half-apply, caps hold', async () => {
    const issue = await createIssue({ quotaIV: 100000, caps: [300, 100000, 100000] });
    const clients = await Promise.all(Array.from({ length: 200 }, () => createClient('IV')));
    const res = await Promise.all(
      clients.map((c, i) => {
        const lines = [{ series: 'S1', units: 10 }, { series: 'S2', units: 10 }, { series: 'S3', units: 10 }];
        return apply(issue.id, c.token, i % 2 ? lines : [...lines].reverse());
      }),
    );
    assert.equal(res.filter((r) => r.statusCode >= 500).length, 0);
    const declines = res.filter((r) => r.statusCode === 409).map((r) => r.json());
    assert.ok(declines.length > 0);
    assert.ok(declines.every((d) => d.reason === 'series_exhausted' && d.series === 'S1'));
    const s = await state(issue.id);
    const byCode = Object.fromEntries(s.series.map((x: any) => [x.code, x]));
    assert.equal(byCode.S1.accepted_units, 300);
    assert.equal(byCode.S2.accepted_units, 300);
    assert.equal(byCode.S3.accepted_units, 300);
    assert.equal(cat(s, 'IV').accepted_units, 900);
    assert.equal(s.reconciliation.ok, true);
    const apps = await listApps(issue.id);
    assert.ok(apps.every((a) => a.lines.length === 3));
  });

  test('metrics reconcile with GET /issues/{id}', async () => {
    const issue = await createIssue({ quotaIV: 50 });
    const c = await createClient('IV');
    await apply(issue.id, c.token, [{ series: 'S1', units: 30 }]);
    await apply(issue.id, c.token, [{ series: 'S1', units: 30 }]); // declined
    await new Promise((r) => setTimeout(r, 1100)); // metrics snapshot cache
    const m = (await app.inject({ method: 'GET', url: '/metrics' })).body;
    assert.match(m, new RegExp(`ncd_units_available\\{issue="${issue.id}",category="IV"\\} 20`));
    assert.match(m, new RegExp(`ncd_applications_accepted_total\\{issue="${issue.id}",category="IV"\\} 1`));
    assert.match(m, new RegExp(`ncd_applications_declined_total\\{issue="${issue.id}",reason="category_exhausted"\\} 1`));
    assert.match(m, new RegExp(`ncd_series_units_available\\{issue="${issue.id}",series="S1"\\} 14970`));
  });
});
