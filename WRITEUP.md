# WRITEUP: NCD order book

## 1. The atomic decision

Each application is **one call** to the PL/pgSQL function `ncd_apply`
(`migrations/002_apply_withdraw.sql`), run as one autocommit statement at READ COMMITTED.
Correctness does not come from the isolation level. It comes from **guarded updates**:

```sql
UPDATE issue_categories SET accepted_units = accepted_units + $n
 WHERE issue_id = $i AND code = $cat AND accepted_units + $n <= quota_units;   -- 0 rows => decline
```

Postgres locks the row and then re-checks the `WHERE` clause against the newest committed
version. Two transactions can therefore never both fit under the last few units. Series caps
use the same guard per series. The PAN limit is an upsert keyed on `(issue, category, PAN)`, not
on the client code, so every account that shares a PAN queues on one row:
`INSERT … ON CONFLICT DO UPDATE SET amount = amount + x WHERE amount + x <= limit`. If any guard
fails after an earlier one succeeded, the function raises SQLSTATE `NC409`, which aborts the
statement and rolls back everything: counters, PAN exposure and idempotency key. **All or
nothing; no half-applied application can commit.** As a second line of defence, `CHECK
(accepted_units BETWEEN 0 AND quota_units)` on every counter makes the database itself refuse
to commit an over-allotment.

`available_units` is never stored. It is always computed as `quota − accepted` from the same
row, so `available + accepted == quota` holds by construction. Lines and counters are written in
the same transaction, so `sum(lines) == accepted`. The burst script verifies both during the
burst and afterwards.

**Lock order (deadlock-free)** — every writer takes locks in this order:
own idempotency key, or the application row being withdrawn → **the one category row** →
**series rows sorted by code (`COLLATE "C"`), never in request order** → **PAN row** →
**issue row last**. Close locks only the issue row. A quota change locks the category, then
series in order. Because the order is global and total, S1+S2+S3 and S3+S2+S1 lock the same
rows the same way, and a cycle can't form. A `40P01` retry exists as a safety net and is
counted in `ncd_db_retries_total`. It stayed at 0 under the opposite-order storm.

**Partial fill:** all-or-nothing, so a sold-out category's leftover is always smaller than the
smallest declined request.

**FCFS sequence:** the last step is
`UPDATE issues SET last_seq = last_seq + 1 WHERE status = 'open' RETURNING last_seq`. The row
stays locked until commit, so sequence numbers are handed out **in commit order** across the
whole issue: the next transaction can't take a number until the previous one has committed.

**Fast path:** before taking any lock, the function reads the committed state. If the category
or series is already short, the PAN is over its limit, or the issue is closed, it declines
immediately. After sell-out the stampede never queues on the hot row. These reads only ever
*decline*; only a guarded update can *accept*.

## 2. Idempotency

Keys live in `idempotency_keys`, with primary key `(client_code, key)`. The function checks for
a committed key first and replays it. Otherwise it `INSERT … ON CONFLICT DO NOTHING`s the key
**in the same transaction** that moves the counters:
- If a twin request with the same key is in flight, the insert blocks until the twin finishes.
- If the twin committed, we replay its stored response (200, `Idempotent-Replay: true`).
- If the twin rolled back (it was declined), our insert succeeds and we evaluate the request
  ourselves.

A crash between "quota moved" and "key stored" is impossible because it is one commit. The
body hash is SHA-256 over the canonical (sorted) lines, stored with the key along with the issue
id. A different hash or a different issue means 409 `idempotency_conflict`. Only accepted outcomes are stored, so a retry of a declined
request is re-evaluated. Keys live as long as the issue's book. In production I'd purge them
some days after allotment.

## 3. Close and withdraw races

Close is a single `UPDATE issues SET status='closed'`. Every accepting transaction holds that
same row as its last lock until it commits. So close waits for in-flight accepts to commit, and
anything that reaches the row after close sees `closed` and rolls back. Results:
- no application commits after close returns
- no `sequence_no` is issued after close
- `closed_at` is later than every `accepted_at`

Withdraw first flips the application row with `WHERE status='accepted'`. Of ten parallel
withdraws, one wins and nine see `withdrawn`. Only the winner gives units back, in the same
lock order, and it finishes with `SELECT … FOR SHARE` on the issue row, which conflicts with
close. A withdraw can't push available above quota: it only reverses a decrement that actually
happened, and `CHECK (accepted_units >= 0)` backs that up. A non-owner gets the same 404 as a
missing id.

## 4. Hot-row throughput

What limits throughput is that **accepts on one category are serialised**: each holds the
Category IV row from its guarded update until commit, and commit includes the WAL fsync. That
ceiling is roughly `1 / (server work + commit latency)` per category. Measured locally:
21,953 requests (516 accepts) in 6.2 s, p99 488 ms. On the live free tier (Render ≈0.1 CPU +
Neon, Singapore): 21,987 requests (588 accepts), 0 5xx, p50 2.1 s, p99 3.6 s, 26/26 checks. There
the instance CPU, not the row lock, is the bottleneck. The fast path takes most of the load
because declines don't lock.

To raise the ceiling without giving up correctness:
1. Keep doing what I already do: one round trip per decision, no locks held across the network.
2. **Sharded sub-counters:** split Category IV into N rows, each with a slice of the quota. An
   application takes the first shard that can fit it, using the same guarded update. Rebalance
   by moving quota between shards with guarded transfers. The sum stays `<= quota` because
   every shard is guarded.
3. Group commit (`commit_delay`) on the database, and faster WAL storage.

The single issue-row sequence is a second serial point. If per-category order were acceptable,
it could move to per-category sequences.

## 5. Downstream failure (exchange upload)

Use a transactional outbox. `ncd_apply` also inserts an `exchange_outbox(application_id, op='bid')`
row in the same commit, and withdraw inserts `op='cancel'`. A worker claims rows with
`FOR UPDATE SKIP LOCKED`, uploads them with the application id as the exchange-side idempotency
reference, and marks them done. On failure it retries with backoff. The application stays
`accepted` and is reported as `pending_upload`. Alert on outbox age. Order per application is
bid before cancel, and a cancel whose bid never left the outbox cancels it locally. After
repeated failure the row goes to a dead-letter queue and operations reconcile it. The investor
is never silently dropped.

## 6. Consistency vs availability

I choose **consistency**. All decisions are made on the single Postgres primary. If it is
unreachable, the API returns 503 `database_unavailable` and `/readyz` goes red. It never
accepts from a cache or a replica. Because the idempotency key commits atomically with the
decision, a client that retries with the same key after a failover gets exactly-once. With
synchronous replication to a standby, an acknowledged accept survives a failover. Asynchronous
replication could lose the last accepts, so for issue day I would run synchronous.

## 7. What pages me at 10:02

- any 5xx (`ncd_http_request_duration_seconds_count{status=~"5.."}`)
- `ncd_metrics_db_up == 0` or `/readyz` failing
- apply p99 above 2 s
- `ncd_db_retries_total` above 0, which would mean the lock order is broken
- a reconciliation monitor that polls `?reconcile=true` and alerts if `ok` is ever false
- `ncd_units_available` flat while requests flow (the pipeline is stuck), or falling faster than
  the accepted rate
- outbox age, in production

## 8. AI usage

## 8. AI Usage

AI tools were used selectively as development assistants throughout the project, primarily to improve implementation efficiency and code quality.

The assistance was used for:

- **Implementation assistance:** Helping with language-specific syntax, boilerplate code, framework usage, configuration, and repetitive implementation tasks.
- **Debugging:** Analysing error messages, stack traces, and unexpected behaviour to identify potential causes and explore possible fixes.
- **Code review:** Reviewing implementation for edge cases, potential bugs, exception handling, consistency, and maintainability.
- **Testing assistance:** Identifying additional edge cases, preparing test inputs, and suggesting scenarios to validate API behaviour, particularly around concurrent requests, retries, and invalid inputs.
- **Documentation:** Improving the clarity and structure of technical documentation, API descriptions, setup instructions, and project explanations.

**Independent decisions and responsibility:**

The problem analysis, overall architecture, system design, implementation strategy, concurrency-control approach, transaction boundaries, locking strategy, idempotency design, and trade-offs were independently reasoned and decided by me. AI suggestions were treated as references rather than authoritative solutions. I evaluated the suggestions against the requirements and retained responsibility for the final implementation, technical decisions, and correctness of the system.

AI-generated suggestions were not accepted blindly; they were reviewed and adapted to the project's requirements.

## 9. Next

Sharded quota with rebalancing for Category IV. The exchange outbox and worker. The UPI
mandate-hold state (`blocked → accepted`, expiring holds that return units through the
withdraw path). A k6 soak test. Grafana dashboards and alert rules checked into the repo.
