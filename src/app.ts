import { randomUUID } from 'node:crypto';
import Fastify, { FastifyInstance, FastifyReply, FastifyRequest, LogController } from 'fastify';
import { config } from './config';
import { pool, query } from './db';
import { investorFromRequest, requireAdmin, signToken } from './auth';
import { dbRetriesTotal, declinedTotal, httpDuration, registry, sidePool } from './metrics';
import { getIssueState } from './issues';
import { Invalid, UUID_RE, maskPan, parseClient, parseIssue, parseLines } from './validate';

export type AppState = { migrated: boolean };

const REQUEST_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const onRetry = (code: string) => dbRetriesTotal.inc({ sqlstate: code });

function unprocessable(reply: FastifyReply, reason: string, message: string, extra: object = {}) {
  return reply.code(422).send({ error: 'unprocessable', reason, message, ...extra });
}

function declined(reply: FastifyReply, reason: string, extra: object = {}) {
  return reply.code(409).send({ status: 'declined', reason, ...extra });
}

function unauthorized(reply: FastifyReply) {
  return reply.code(401).send({ error: 'unauthorized', message: 'missing or invalid bearer token' });
}

const NET_ERRORS = new Set(['ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'ENOTFOUND', 'EAI_AGAIN', 'EPIPE']);
function isDbUnavailable(err: any): boolean {
  const code = String(err?.code ?? '');
  return (
    NET_ERRORS.has(code) ||
    code.startsWith('08') || // connection exceptions
    code === '57P01' || code === '57P02' || code === '57P03' || // admin shutdown / crash / cannot connect now
    /Connection terminated|timeout exceeded when trying to connect/i.test(String(err?.message ?? ''))
  );
}

function notFound(reply: FastifyReply, what = 'not found') {
  return reply.code(404).send({ error: 'not_found', message: what });
}

export function buildApp(state: AppState): FastifyInstance {
  const app = Fastify({
    trustProxy: true,
    bodyLimit: 5 * 1024 * 1024,
    // We log one structured line per request ourselves (onResponse hook below).
    logController: new LogController({ disableRequestLogging: true, requestIdLogLabel: 'request_id' }),
    genReqId: (req) => {
      const h = req.headers['x-request-id'];
      return typeof h === 'string' && REQUEST_ID_RE.test(h) ? h : randomUUID();
    },
    logger: {
      level: config.logLevel,
      base: { service: 'ncd-orderbook' },
      timestamp: () => `,"time":"${new Date().toISOString()}"`,
      formatters: { level: (label) => ({ level: label }) },
      // Defence in depth: we never log request objects or headers, but if anything ever does,
      // the bearer token, admin key and any PAN field are censored.
      redact: {
        paths: ['req.headers.authorization', 'req.headers["x-admin-key"]', 'headers.authorization', 'pan', '*.pan', 'token'],
        censor: '[REDACTED]',
      },
      serializers: {
        // pg errors can carry row values in `detail`; only keep the safe parts.
        err: ((e: any) => ({ type: e?.name, message: e?.message, code: e?.code })) as any,
      },
    },
  });

  // Tolerate `Content-Type: application/json` with an empty body (e.g. close / withdraw).
  app.removeContentTypeParser('application/json');
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (_req, body, done) => {
    const text = String(body ?? '');
    if (text.trim() === '') return done(null, {});
    try {
      done(null, JSON.parse(text));
    } catch {
      const err: any = new Error('request body is not valid JSON');
      err.statusCode = 400;
      done(err, undefined);
    }
  });

  app.addHook('onRequest', async (req, reply) => {
    reply.header('X-Request-Id', req.id);
  });

  app.addHook('onResponse', async (req, reply) => {
    const route = req.routeOptions?.url ?? 'unmatched';
    const seconds = reply.elapsedTime / 1000;
    httpDuration.observe({ method: req.method, route, status: String(reply.statusCode) }, seconds);
    if (route === '/metrics' || route === '/healthz' || route === '/readyz') return;
    req.log.info(
      { method: req.method, route, status: reply.statusCode, ms: Math.round(reply.elapsedTime * 10) / 10 },
      'request completed',
    );
  });

  app.setErrorHandler((err: any, req, reply) => {
    if (err instanceof Invalid) return unprocessable(reply, err.reason, err.message);
    const status = typeof err.statusCode === 'number' ? err.statusCode : 500;
    if (status < 500) {
      // Malformed JSON, wrong content type, etc. are input problems, not server problems.
      return unprocessable(reply, 'malformed_request', err.message);
    }
    if (isDbUnavailable(err)) {
      // Nothing was decided: the transaction never committed, so a retry is safe (and the
      // idempotency key makes it exactly-once).
      req.log.warn({ err }, 'database unavailable');
      return reply.code(503).header('Retry-After', '1').send({ error: 'database_unavailable', request_id: req.id });
    }
    req.log.error({ err }, 'unhandled error');
    return reply.code(500).send({ error: 'internal', request_id: req.id });
  });

  app.setNotFoundHandler((_req, reply) => notFound(reply, 'route not found'));

  // ---------------------------------------------------------------- health & metrics

  app.get('/', async () => ({
    service: 'ncd-orderbook',
    docs: 'https://github.com/mmp277/ncd-orderbook#readme',
    endpoints: [
      'GET /healthz', 'GET /readyz', 'GET /metrics',
      'POST /clients (admin)', 'POST /auth/token (admin)', 'POST /issues (admin)',
      'GET /issues/{id}', 'POST /issues/{id}/close (admin)', 'GET /issues/{id}/applications (admin)',
      'POST /issues/{id}/applications (investor)', 'POST /applications/{id}/withdraw (investor)',
    ],
  }));

  app.get('/healthz', async () => ({ status: 'ok' }));

  // Readiness actually talks to the database (via a side pool that a stampede can't starve)
  // and fails closed: any error or a 2s timeout is a 503.
  app.get('/readyz', async (_req, reply) => {
    if (!state.migrated) return reply.code(503).send({ status: 'not_ready', reason: 'migrations_pending' });
    try {
      await Promise.race([
        sidePool.query('SELECT 1'),
        new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 2000)),
      ]);
      return { status: 'ready', database: 'ok' };
    } catch {
      return reply.code(503).send({ status: 'not_ready', reason: 'database_unreachable' });
    }
  });

  app.get('/metrics', async (_req, reply) => {
    reply.header('Content-Type', registry.contentType);
    return registry.metrics();
  });

  // ---------------------------------------------------------------- admin: clients & tokens

  app.post('/clients', { preHandler: requireAdmin }, async (req, reply) => {
    // Bulk form: an array of clients (handy for seeding 25k clients quickly).
    if (Array.isArray(req.body)) {
      if (req.body.length === 0 || req.body.length > 5000) {
        return unprocessable(reply, 'invalid_body', 'bulk create takes 1-5000 clients');
      }
      const list = req.body.map(parseClient);
      const rows = await query<{ n: string }>(
        `WITH ins AS (
           INSERT INTO clients (client_code, pan, category)
           SELECT * FROM unnest($1::text[], $2::text[], $3::text[])
           ON CONFLICT (client_code) DO NOTHING RETURNING 1)
         SELECT count(*) AS n FROM ins`,
        [list.map((c) => c.client_code), list.map((c) => c.pan), list.map((c) => c.category)],
      );
      const created = Number(rows[0].n);
      req.log.info({ created, existing: list.length - created }, 'clients bulk created');
      return reply.code(201).send({ created, existing: list.length - created });
    }

    const c = parseClient(req.body);
    const inserted = await query(
      `INSERT INTO clients (client_code, pan, category) VALUES ($1, $2, $3)
       ON CONFLICT (client_code) DO NOTHING RETURNING client_code`,
      [c.client_code, c.pan, c.category],
    );
    const body = { client_code: c.client_code, pan_masked: maskPan(c.pan), category: c.category };
    if (inserted.length === 1) {
      req.log.info({ client_code: c.client_code, category: c.category }, 'client created');
      return reply.code(201).send(body);
    }
    // Same client posted again: idempotent 200 if identical, 409 if it conflicts.
    const existing = await query<{ pan: string; category: string }>(
      'SELECT pan, category FROM clients WHERE client_code = $1',
      [c.client_code],
    );
    if (existing[0] && existing[0].pan === c.pan && existing[0].category === c.category) {
      return reply.code(200).send(body);
    }
    return reply.code(409).send({ status: 'declined', reason: 'client_exists', client_code: c.client_code });
  });

  app.post('/auth/token', { preHandler: requireAdmin }, async (req, reply) => {
    const b = req.body as any;
    if (!b || typeof b.client_code !== 'string') {
      return unprocessable(reply, 'invalid_client_code', 'client_code is required');
    }
    const rows = await query('SELECT 1 FROM clients WHERE client_code = $1', [b.client_code]);
    if (rows.length === 0) return notFound(reply, 'unknown client_code');
    return {
      token: signToken(b.client_code),
      token_type: 'Bearer',
      expires_in: config.tokenTtlSeconds,
      client_code: b.client_code,
    };
  });

  // ---------------------------------------------------------------- admin: issues

  app.post('/issues', { preHandler: requireAdmin }, async (req, reply) => {
    const issue = parseIssue(req.body);
    const id = randomUUID();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        'INSERT INTO issues (id, name, face_value_paise, min_units) VALUES ($1, $2, $3, $4)',
        [id, issue.name, issue.face_value_paise, issue.min_units],
      );
      await client.query(
        `INSERT INTO issue_series (issue_id, code, tenor_months, coupon_bps, frequency, cap_units)
         SELECT $1, * FROM unnest($2::text[], $3::int[], $4::int[], $5::text[], $6::int[])`,
        [
          id,
          issue.series.map((s) => s.code),
          issue.series.map((s) => s.tenor_months),
          issue.series.map((s) => s.coupon_bps),
          issue.series.map((s) => s.frequency),
          issue.series.map((s) => s.cap_units),
        ],
      );
      await client.query(
        `INSERT INTO issue_categories (issue_id, code, quota_units, per_pan_limit_paise)
         SELECT $1, * FROM unnest($2::text[], $3::int[], $4::bigint[])`,
        [
          id,
          issue.categories.map((c) => c.code),
          issue.categories.map((c) => c.quota_units),
          issue.categories.map((c) => c.per_pan_limit_paise),
        ],
      );
      await client.query('COMMIT');
    } catch (e) {
      await client.query('ROLLBACK').catch(() => {});
      throw e;
    } finally {
      client.release();
    }
    req.log.info({ issue_id: id, name: issue.name }, 'issue created');
    return reply.code(201).send(await getIssueState(id));
  });

  app.get('/issues/:id', async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!UUID_RE.test(id)) return notFound(reply, 'issue not found');
    const q = req.query as { reconcile?: string };
    const s = await getIssueState(id, q.reconcile === 'true' || q.reconcile === '1');
    return s ?? notFound(reply, 'issue not found');
  });

  // Close is a single UPDATE of the issue row. Every accepting transaction takes that same row
  // lock as its last step and holds it to commit, so this UPDATE waits for in-flight accepts to
  // commit, and every transaction that reaches the row afterwards sees status = 'closed'.
  app.post('/issues/:id/close', { preHandler: requireAdmin }, async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!UUID_RE.test(id)) return notFound(reply, 'issue not found');
    const rows = await query<{ last_seq: string; closed_at: Date; was_open: boolean }>(
      `UPDATE issues SET status = 'closed', closed_at = coalesce(closed_at, clock_timestamp())
        WHERE id = $1
       RETURNING last_seq, closed_at, true AS was_open`,
      [id],
    );
    if (rows.length === 0) return notFound(reply, 'issue not found');
    req.log.info({ issue_id: id, last_sequence_no: Number(rows[0].last_seq) }, 'issue closed');
    return getIssueState(id);
  });

  // Admin quota / cap change (e.g. green-shoe). Each is one guarded UPDATE that refuses to drop
  // below what is already accepted; categories before series, series in code order.
  app.patch('/issues/:id', { preHandler: requireAdmin }, async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!UUID_RE.test(id)) return notFound(reply, 'issue not found');
    const b = (req.body ?? {}) as any;
    const cats: { code: string; quota_units: number }[] = Array.isArray(b.categories) ? b.categories : [];
    const ser: { code: string; cap_units: number }[] = Array.isArray(b.series) ? b.series : [];
    for (const x of [...cats.map((c) => c.quota_units), ...ser.map((s) => s.cap_units)]) {
      if (!Number.isSafeInteger(x) || x < 0 || x > 1e9) return unprocessable(reply, 'invalid_units', 'bad quota/cap');
    }
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      for (const c of [...cats].sort((a, b2) => (a.code < b2.code ? -1 : 1))) {
        const r = await client.query(
          `UPDATE issue_categories SET quota_units = $3 WHERE issue_id = $1 AND code = $2 AND accepted_units <= $3`,
          [id, c.code, c.quota_units],
        );
        if (r.rowCount !== 1) {
          await client.query('ROLLBACK');
          return declined(reply, 'quota_below_accepted', { category: c.code });
        }
      }
      for (const s of [...ser].sort((a, b2) => (a.code < b2.code ? -1 : 1))) {
        const r = await client.query(
          `UPDATE issue_series SET cap_units = $3 WHERE issue_id = $1 AND code = $2 AND accepted_units <= $3`,
          [id, s.code, s.cap_units],
        );
        if (r.rowCount !== 1) {
          await client.query('ROLLBACK');
          return declined(reply, 'cap_below_accepted', { series: s.code });
        }
      }
      await client.query('COMMIT');
    } catch (e) {
      await client.query('ROLLBACK').catch(() => {});
      throw e;
    } finally {
      client.release();
    }
    return getIssueState(id);
  });

  // Admin view of every application in an issue (used by the burst script to verify FCFS order,
  // the close line and line-level reconciliation). PAN is masked.
  app.get('/issues/:id/applications', { preHandler: requireAdmin }, async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!UUID_RE.test(id)) return notFound(reply, 'issue not found');
    const rows = await query(
      `SELECT a.id AS application_id, a.client_code, ncd_mask_pan(a.pan) AS pan_masked, a.category,
              a.total_units, a.amount_paise, a.sequence_no, a.status, a.accepted_at, a.withdrawn_at,
              (SELECT json_agg(json_build_object('series', l.series, 'units', l.units) ORDER BY l.line_no)
                 FROM application_lines l WHERE l.application_id = a.id) AS lines
         FROM applications a WHERE a.issue_id = $1 ORDER BY a.sequence_no`,
      [id],
    );
    return {
      issue_id: id,
      count: rows.length,
      applications: rows.map((r) => ({ ...r, amount_paise: Number(r.amount_paise), sequence_no: Number(r.sequence_no) })),
    };
  });

  // ---------------------------------------------------------------- investor: apply & withdraw

  app.post('/issues/:id/applications', async (req: FastifyRequest, reply) => {
    const clientCode = investorFromRequest(req);
    if (!clientCode) return unauthorized(reply);
    const { id } = req.params as { id: string };
    if (!UUID_RE.test(id)) return notFound(reply, 'issue not found');

    const keyHeader = req.headers['idempotency-key'];
    const key = typeof keyHeader === 'string' ? keyHeader.trim() : '';
    if (key.length === 0 || key.length > 200) {
      return unprocessable(reply, 'missing_idempotency_key', 'Idempotency-Key header (1-200 chars) is required');
    }
    const lines = parseLines(req.body); // identity fields in the body are never read

    let result: any;
    try {
      const rows = await query<{ r: any }>(
        'SELECT ncd_apply($1, $2, $3, $4, $5::text[], $6::int[]) AS r',
        [id, clientCode, key, lines.hash, lines.series, lines.units],
        onRetry,
      );
      result = rows[0].r;
    } catch (err: any) {
      if (err?.code !== 'NC409') throw err;
      result = { kind: 'declined', reason: err.message, series: err.detail || undefined };
    }

    const log = { client_code: clientCode, issue_id: id, units: lines.units.reduce((a, b) => a + b, 0) };
    switch (result.kind) {
      case 'accepted':
        req.log.info(
          { ...log, outcome: 'accepted', application_id: result.body.application_id, sequence_no: result.body.sequence_no },
          'application',
        );
        return reply.code(201).send(result.body);
      case 'replay':
        declinedTotal.inc({ issue: id, reason: 'idempotent_replay' });
        req.log.info({ ...log, outcome: 'idempotent_replay', application_id: result.body.application_id }, 'application');
        return reply.code(200).header('Idempotent-Replay', 'true').send(result.body);
      case 'declined': {
        declinedTotal.inc({ issue: id, reason: result.reason });
        req.log.info({ ...log, outcome: 'declined', reason: result.reason, series: result.series }, 'application');
        return declined(reply, result.reason, result.series ? { series: result.series } : {});
      }
      case 'invalid':
        req.log.info({ ...log, outcome: 'invalid', reason: result.reason }, 'application');
        return unprocessable(reply, result.reason, result.reason.replace(/_/g, ' '), {
          ...(result.series ? { series: result.series } : {}),
          ...(result.min_units ? { min_units: result.min_units } : {}),
        });
      case 'not_found':
        return notFound(reply, 'issue not found');
      case 'unauthorized':
        return unauthorized(reply);
      default:
        throw new Error(`unexpected apply result ${result.kind}`);
    }
  });

  app.post('/applications/:id/withdraw', async (req, reply) => {
    const clientCode = investorFromRequest(req);
    if (!clientCode) return unauthorized(reply);
    const { id } = req.params as { id: string };
    if (!UUID_RE.test(id)) return notFound(reply, 'application not found');

    let result: any;
    try {
      const rows = await query<{ r: any }>('SELECT ncd_withdraw($1, $2) AS r', [id, clientCode], onRetry);
      result = rows[0].r;
    } catch (err: any) {
      if (err?.code !== 'NC409') throw err;
      result = { kind: 'declined', reason: err.message };
    }
    switch (result.kind) {
      case 'withdrawn':
        req.log.info({ client_code: clientCode, application_id: id, outcome: 'withdrawn' }, 'withdrawal');
        return reply.code(200).send(result.body);
      case 'declined':
        req.log.info({ client_code: clientCode, application_id: id, outcome: 'declined', reason: result.reason }, 'withdrawal');
        return declined(reply, result.reason);
      default:
        // Not yours or does not exist: same answer, nothing changes.
        req.log.info({ client_code: clientCode, application_id: id, outcome: 'not_found' }, 'withdrawal');
        return notFound(reply, 'application not found');
    }
  });

  app.get('/applications/:id', async (req, reply) => {
    const clientCode = investorFromRequest(req);
    if (!clientCode) return unauthorized(reply);
    const { id } = req.params as { id: string };
    if (!UUID_RE.test(id)) return notFound(reply, 'application not found');
    const rows = await query(
      `SELECT a.id AS application_id, a.issue_id, a.client_code, ncd_mask_pan(a.pan) AS pan_masked, a.category,
              (SELECT json_agg(json_build_object('series', l.series, 'units', l.units) ORDER BY l.line_no)
                 FROM application_lines l WHERE l.application_id = a.id) AS lines,
              a.total_units, a.amount_paise, a.sequence_no, a.status
         FROM applications a WHERE a.id = $1 AND a.client_code = $2`,
      [id, clientCode],
    );
    if (!rows[0]) return notFound(reply, 'application not found');
    return { ...rows[0], amount_paise: Number(rows[0].amount_paise), sequence_no: Number(rows[0].sequence_no) };
  });

  return app;
}
