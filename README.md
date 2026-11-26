# NCD Public Issue Order Book

A JSON API that takes investor applications for a public NCD issue and allots them
first-come-first-served against category quotas, per-series caps and a per-PAN limit. It stays
correct when tens of thousands of investors apply in the same second.

- **Stack:** Node.js 22 + TypeScript (Fastify), PostgreSQL 16. One database, no in-memory state.
- **Correctness:** every apply is one call to a PL/pgSQL function that uses guarded updates in a
  fixed lock order. See [WRITEUP.md](WRITEUP.md).
- **Partial-fill rule:** **all-or-nothing.** An application is accepted whole across all its
  lines, or declined and nothing moves.

## Run it

```bash
docker compose up --build      # http://localhost:8080, admin key: local-admin-key
```

Migrations run automatically on startup, so there are no manual steps. Override secrets with a
`.env` file (`ADMIN_KEY=...`, `JWT_SECRET=...`).

Without Docker (Node 20+ and a Postgres you already have):

```bash
npm ci && npm run build
DATABASE_URL=postgres://user:pass@localhost:5432/ncd ADMIN_KEY=dev node dist/index.js
```

## One-command burst

```bash
ADMIN_KEY=<key> ./burst.sh https://<your-host>          # or:
node burst/burst.mjs https://<your-host> <ADMIN_KEY>     # or:
make burst BASE_URL=https://<your-host> ADMIN_KEY=<key>  # make burst-quick = 2k clients
```

It needs only Node 18+ (no `npm install`). It:
1. waits for `/readyz` (survives a cold start)
2. seeds 20,000 clients through the API, with 40 PANs shared by two client codes each, and
   issues a token for every client
3. runs targeted probes on a separate issue:
   - 50 parallel requests with the same key
   - the same key with a different body
   - 20 + 20 parallel ₹1 lakh applications on one shared PAN
   - body spoofing
   - withdrawing someone else's application
   - 10 parallel withdraws of one application
   - apply and withdraw after close
4. fires the Category IV stampede, about 22,000 requests:
   - 10% are same-key retries
   - lines are sent as S1+S2+S3 and S3+S2+S1
   - S1 is capped so it sells out while the category still has room
   - the issue is closed after 70% of requests have been sent
   - `GET /issues/{id}` is polled the whole time and the invariant is checked on every poll
5. prints the outcome distribution, p50/p95/p99 latency and the final per-category and
   per-series reconciliation, then checks every point of the correctness bar plus the metrics
   cross-check. It exits non-zero on any failure and writes `burst-report-<run>.json`.

Tunables (env vars): `CLIENTS` `CONCURRENCY` `QUOTA_IV` `S1_CAP` `SHARED_PANS` `RETRY_PCT`
`CLOSE_AT` `TIMEOUT_MS`.

Results:

| Target | Requests | 5xx | p50 / p99 | Checks |
|---|---|---|---|---|
| **Live**: Render free (≈0.1 CPU) + Neon free, Singapore | 21,987 (20k clients) | 0 | 2.1 s / 3.6 s | 26/26 |
| Local laptop, Postgres 17 | 21,953 (20k clients) | 0 | 99 ms / 488 ms | 26/26 |

In the live run Category IV sold out at exactly 20,000/20,000, `GET /issues/{id}` was polled 46
times during the burst with 0 invariant violations, and the metrics matched the observed
outcomes to the unit. Live latency is dominated by the free instance's CPU share while 400
requests are in flight; no request failed or timed out.

## API

Admin endpoints take `X-Admin-Key: <key>` (or `Authorization: Bearer <key>`). Investor
endpoints take `Authorization: Bearer <token from /auth/token>`.

| Method & path | Who | Notes |
|---|---|---|
| `POST /clients` | admin | `{client_code, pan, category}` → 201. Repeating an identical client gives 200; a conflicting one gives 409. Also accepts an **array** (up to 5,000) for bulk seeding. |
| `POST /auth/token` | admin | `{client_code}` → `{token}` (HS256 JWT, `sub` = client code, 24 h) |
| `POST /issues` | admin | Body as in the brief → 201 with the issue state |
| `GET /issues/{id}` | public | Per category: `quota/accepted/available_units`. Per series: `cap/accepted/available_units`. Add `?reconcile=true` to also sum the accepted lines in the same snapshot. |
| `POST /issues/{id}/applications` | investor | `Idempotency-Key` header required. `{lines:[{series,units}]}` → 201. A replay gives 200 + `Idempotent-Replay: true`. |
| `POST /applications/{id}/withdraw` | investor (owner) | 200. Not your application → 404. Already withdrawn → 409 `already_withdrawn`. After close → 409 `issue_closed`. |
| `GET /applications/{id}` | investor (owner) | |
| `POST /issues/{id}/close` | admin | Hard line; returns the final state including `last_sequence_no` |
| `PATCH /issues/{id}` | admin | `{categories:[{code,quota_units}], series:[{code,cap_units}]}`. Never goes below what is already accepted. |
| `GET /issues/{id}/applications` | admin | The full book in sequence order, PAN masked |
| `GET /healthz` `GET /readyz` `GET /metrics` | public | `/readyz` pings the DB through a side pool and fails closed (503) |

Declines are 409 `{status:"declined", reason}` with reason `category_exhausted`,
`series_exhausted` (plus `series`), `pan_limit_exceeded`, `idempotency_conflict` or
`issue_closed`. Bad input is 422 `{reason}`. A missing or bad token is 401. If the database is
unreachable the answer is 503 `database_unavailable` with `Retry-After`; nothing was committed,
so it is safe to retry with the same key.

## Observability

- **Metrics** (`/metrics`):
  - `ncd_applications_accepted_total{issue,category}`, `ncd_withdrawals_total{issue}`,
    `ncd_units_available{issue,category}`, `ncd_series_units_available{issue,series}` (plus
    `ncd_units_accepted`, `ncd_units_quota`, `ncd_last_sequence_no`, `ncd_issue_open`) are
    **read from the database at scrape time**. They can't drift after a restart, and every
    instance reports the same global value (use `max by`).
  - `ncd_applications_declined_total{issue,reason}` (reasons plus `idempotent_replay`) and
    `ncd_http_request_duration_seconds{method,route,status}` are counted per instance (use
    `sum by` across instances).
- **Logs:** JSON on stdout, one line per request, with `request_id` (also returned as
  `X-Request-Id`; an incoming `X-Request-Id` is honoured). Every application logs
  `client_code`, `outcome` and `reason`. PANs are never logged and tokens are never logged.
  Redaction is a backstop.

## Tests

```bash
DATABASE_URL=postgres://... npm test
```

The integration tests run real concurrency against Postgres. They cover over-allotment,
leftover vs. smallest decline, FCFS order, 50x idempotency, shared-PAN limit, spoofing, foreign
withdraw, 10x withdraw, close race, the opposite-order multi-series storm, and metrics
reconciliation. CI runs them, then does `docker compose up` from a clean checkout and runs a
2k-client burst against it.

## Deploy (free tier: Render + Neon)

1. **Neon** (free): create a project in **AWS ap-southeast-1 (Singapore)** and copy the
   **direct** (not `-pooler`) connection string, ending in `?sslmode=require`.
2. **Render** (free): New → Blueprint → this repo (uses `render.yaml`, region Singapore). Set
   `DATABASE_URL` to the Neon string. `ADMIN_KEY` and `JWT_SECRET` are generated; read
   `ADMIN_KEY` from the Render dashboard.
3. The health check path is `/readyz`. Logs: Render dashboard → Logs (live tail).

Free-tier caveats: Render free instances sleep after 15 minutes idle (the first request wakes
them in ~30–60 s), and the CPU is small.
