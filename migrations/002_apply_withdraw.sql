-- 002: the atomic decisions, as server-side functions.
--
-- Why functions: the whole apply decision runs in ONE round trip, so no row lock is ever held
-- while a packet travels between the app and the database. Lock hold time on the hot
-- Category IV row is therefore just the server-side work plus the commit.
--
-- Isolation: READ COMMITTED. Correctness does NOT come from the isolation level; it comes from
-- guarded UPDATEs ("... SET x = x + n WHERE x + n <= cap"). Postgres takes the row lock, then
-- re-evaluates the WHERE clause against the newest committed version of the row, so two
-- concurrent transactions can never both pass a guard that only one of them fits under.
--
-- GLOBAL LOCK ORDER (every writer follows it, so no cycle and no deadlock is possible):
--     [own idempotency key | the application row being withdrawn]
--       -> issue_categories row (exactly one per transaction)
--       -> issue_series rows, ascending by code COLLATE "C"
--          (never in request order: S1+S2+S3 and S3+S2+S1 lock identically)
--       -> pan_exposure row (keyed on PAN, not client code)
--       -> issues row (last; it hands out the sequence number)
-- Close only locks the issues row. Admin quota changes lock category, then series in order.
--
-- Declines that happen AFTER a counter moved are raised as SQLSTATE 'NC409'. Because the call
-- runs as a single autocommit statement, the error aborts the whole transaction: every counter
-- update and the idempotency key insert are rolled back together. All-or-nothing.

CREATE OR REPLACE FUNCTION ncd_mask_pan(p text) RETURNS text
LANGUAGE sql IMMUTABLE AS $$
    SELECT substr(p, 1, 3) || 'XXXX' || substr(p, 8, 3)
$$;

CREATE OR REPLACE FUNCTION ncd_replay(k idempotency_keys, p_hash text, p_issue uuid) RETURNS jsonb
LANGUAGE sql STABLE AS $$
    SELECT CASE
        WHEN k.request_hash = p_hash AND k.issue_id = p_issue
            THEN jsonb_build_object('kind', 'replay', 'body', k.response)
        ELSE jsonb_build_object('kind', 'declined', 'reason', 'idempotency_conflict')
    END
$$;

CREATE OR REPLACE FUNCTION ncd_apply(
    p_issue   uuid,
    p_client  text,
    p_key     text,
    p_hash    text,
    p_series  text[],
    p_units   integer[]
) RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE
    v_client  clients%ROWTYPE;
    v_issue   issues%ROWTYPE;
    v_cat     issue_categories%ROWTYPE;
    v_key     idempotency_keys%ROWTYPE;
    v_total   integer;
    v_amount  bigint;
    v_bad     text;
    v_pan_amt bigint;
    v_seq     bigint;
    v_app     uuid;
    v_resp    jsonb;
    r         record;
BEGIN
    -- Identity comes from the token (p_client) and the client master, never from the body.
    SELECT * INTO v_client FROM clients WHERE client_code = p_client;
    IF NOT FOUND THEN
        RETURN jsonb_build_object('kind', 'unauthorized');
    END IF;

    SELECT * INTO v_issue FROM issues WHERE id = p_issue;
    IF NOT FOUND THEN
        RETURN jsonb_build_object('kind', 'not_found');
    END IF;

    -- 1. Idempotency, committed state: a retry of a finished request is answered from the key.
    SELECT * INTO v_key FROM idempotency_keys WHERE client_code = p_client AND idem_key = p_key;
    IF FOUND THEN
        RETURN ncd_replay(v_key, p_hash, p_issue);
    END IF;

    -- 2. Validate against the issue definition (422s).
    SELECT u.s INTO v_bad
      FROM unnest(p_series) AS u(s)
     WHERE NOT EXISTS (SELECT 1 FROM issue_series s WHERE s.issue_id = p_issue AND s.code = u.s)
     LIMIT 1;
    IF v_bad IS NOT NULL THEN
        RETURN jsonb_build_object('kind', 'invalid', 'reason', 'unknown_series', 'series', v_bad);
    END IF;

    SELECT sum(u)::integer INTO v_total FROM unnest(p_units) AS u;
    IF v_total < v_issue.min_units THEN
        RETURN jsonb_build_object('kind', 'invalid', 'reason', 'below_min_units', 'min_units', v_issue.min_units);
    END IF;
    v_amount := v_total::bigint * v_issue.face_value_paise;

    -- 3. Lock-free fast declines against the latest committed state. Once a category is sold
    --    out, the stampede is answered here without queueing on the hot row lock. These
    --    reads never accept anything; acceptance only happens through the guarded updates.
    IF v_issue.status <> 'open' THEN
        RETURN jsonb_build_object('kind', 'declined', 'reason', 'issue_closed');
    END IF;

    SELECT * INTO v_cat FROM issue_categories WHERE issue_id = p_issue AND code = v_client.category;
    IF NOT FOUND OR v_cat.quota_units - v_cat.accepted_units < v_total THEN
        RETURN jsonb_build_object('kind', 'declined', 'reason', 'category_exhausted');
    END IF;

    SELECT s.code INTO v_bad
      FROM issue_series s
      JOIN unnest(p_series, p_units) AS u(s, n) ON u.s = s.code
     WHERE s.issue_id = p_issue AND s.cap_units - s.accepted_units < u.n
     ORDER BY s.code COLLATE "C"
     LIMIT 1;
    IF v_bad IS NOT NULL THEN
        RETURN jsonb_build_object('kind', 'declined', 'reason', 'series_exhausted', 'series', v_bad);
    END IF;

    IF v_cat.per_pan_limit_paise IS NOT NULL THEN
        IF v_amount > v_cat.per_pan_limit_paise THEN
            RETURN jsonb_build_object('kind', 'declined', 'reason', 'pan_limit_exceeded');
        END IF;
        SELECT amount_paise INTO v_pan_amt FROM pan_exposure
         WHERE issue_id = p_issue AND category = v_client.category AND pan = v_client.pan;
        IF coalesce(v_pan_amt, 0) + v_amount > v_cat.per_pan_limit_paise THEN
            RETURN jsonb_build_object('kind', 'declined', 'reason', 'pan_limit_exceeded');
        END IF;
    END IF;

    -- 4. Claim the idempotency key. If a twin request with the same key is in flight, this
    --    INSERT waits for it. If the twin commits we replay its answer; if it rolls back
    --    (declined) our insert goes through and we evaluate the request ourselves.
    INSERT INTO idempotency_keys (client_code, idem_key, request_hash, issue_id)
    VALUES (p_client, p_key, p_hash, p_issue)
    ON CONFLICT (client_code, idem_key) DO NOTHING;
    IF NOT FOUND THEN
        SELECT * INTO v_key FROM idempotency_keys WHERE client_code = p_client AND idem_key = p_key;
        RETURN ncd_replay(v_key, p_hash, p_issue);
    END IF;

    -- 5. Guarded updates, in the global lock order.
    -- 5a. Category quota (the hot row).
    UPDATE issue_categories
       SET accepted_units = accepted_units + v_total
     WHERE issue_id = p_issue AND code = v_client.category
       AND accepted_units + v_total <= quota_units
    RETURNING * INTO v_cat;
    IF NOT FOUND THEN
        RAISE EXCEPTION USING ERRCODE = 'NC409', MESSAGE = 'category_exhausted';
    END IF;

    -- 5b. Series caps, sorted by code, independent of the order lines arrived in.
    FOR r IN
        SELECT u.s, u.n FROM unnest(p_series, p_units) AS u(s, n) ORDER BY u.s COLLATE "C"
    LOOP
        UPDATE issue_series
           SET accepted_units = accepted_units + r.n
         WHERE issue_id = p_issue AND code = r.s
           AND accepted_units + r.n <= cap_units;
        IF NOT FOUND THEN
            RAISE EXCEPTION USING ERRCODE = 'NC409', MESSAGE = 'series_exhausted', DETAIL = r.s;
        END IF;
    END LOOP;

    -- 5c. Per-PAN limit, keyed on the PAN so every client code sharing it is serialised.
    IF v_cat.per_pan_limit_paise IS NOT NULL THEN
        INSERT INTO pan_exposure AS e (issue_id, category, pan, amount_paise)
        VALUES (p_issue, v_client.category, v_client.pan, v_amount)
        ON CONFLICT (issue_id, category, pan) DO UPDATE
           SET amount_paise = e.amount_paise + EXCLUDED.amount_paise
         WHERE e.amount_paise + EXCLUDED.amount_paise <= v_cat.per_pan_limit_paise;
        IF NOT FOUND THEN
            RAISE EXCEPTION USING ERRCODE = 'NC409', MESSAGE = 'pan_limit_exceeded';
        END IF;
    END IF;

    -- 5d. Issue row last: must still be open, and hands out the next FCFS sequence number.
    --     We keep this row locked until COMMIT, so sequence numbers follow commit order, and a
    --     concurrent close (which updates this same row) is strictly before or after us.
    UPDATE issues SET last_seq = last_seq + 1
     WHERE id = p_issue AND status = 'open'
    RETURNING last_seq INTO v_seq;
    IF NOT FOUND THEN
        RAISE EXCEPTION USING ERRCODE = 'NC409', MESSAGE = 'issue_closed';
    END IF;

    -- 6. Record the application and remember the response under the idempotency key.
    v_app := gen_random_uuid();
    INSERT INTO applications (id, issue_id, client_code, pan, category, total_units, amount_paise,
                              sequence_no, status, idempotency_key, accepted_at)
    VALUES (v_app, p_issue, p_client, v_client.pan, v_client.category, v_total, v_amount,
            v_seq, 'accepted', p_key, clock_timestamp());

    INSERT INTO application_lines (application_id, series, units, line_no)
    SELECT v_app, u.s, u.n, u.i FROM unnest(p_series, p_units) WITH ORDINALITY AS u(s, n, i);

    v_resp := jsonb_build_object(
        'application_id', v_app,
        'issue_id',       p_issue,
        'client_code',    p_client,
        'pan_masked',     ncd_mask_pan(v_client.pan),
        'category',       v_client.category,
        'lines',          (SELECT jsonb_agg(jsonb_build_object('series', u.s, 'units', u.n) ORDER BY u.i)
                             FROM unnest(p_series, p_units) WITH ORDINALITY AS u(s, n, i)),
        'total_units',    v_total,
        'amount_paise',   v_amount,
        'sequence_no',    v_seq,
        'status',         'accepted'
    );

    UPDATE idempotency_keys SET response = v_resp, application_id = v_app
     WHERE client_code = p_client AND idem_key = p_key;

    RETURN jsonb_build_object('kind', 'accepted', 'body', v_resp);
END;
$$;

-- Withdraw. Exactly-once comes from the status guard on the application row: concurrent
-- withdraws queue on that row lock and only the first sees status = 'accepted'. Units are
-- only ever returned by the transaction that flipped the status, so available can never
-- exceed quota (and the CHECK constraints would refuse it anyway).
CREATE OR REPLACE FUNCTION ncd_withdraw(p_app uuid, p_client text) RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE
    v_app    applications%ROWTYPE;
    v_status text;
    r        record;
BEGIN
    -- Ownership: someone else's application is indistinguishable from a missing one.
    SELECT * INTO v_app FROM applications WHERE id = p_app AND client_code = p_client;
    IF NOT FOUND THEN
        RETURN jsonb_build_object('kind', 'not_found');
    END IF;

    SELECT status INTO v_status FROM issues WHERE id = v_app.issue_id;
    IF v_status <> 'open' THEN
        RETURN jsonb_build_object('kind', 'declined', 'reason', 'issue_closed');
    END IF;

    -- Lock order: application row first (only withdraws ever lock existing applications).
    UPDATE applications SET status = 'withdrawn', withdrawn_at = clock_timestamp()
     WHERE id = p_app AND status = 'accepted'
    RETURNING * INTO v_app;
    IF NOT FOUND THEN
        RETURN jsonb_build_object('kind', 'declined', 'reason', 'already_withdrawn');
    END IF;

    UPDATE issue_categories SET accepted_units = accepted_units - v_app.total_units
     WHERE issue_id = v_app.issue_id AND code = v_app.category;

    FOR r IN
        SELECT series, units FROM application_lines
         WHERE application_id = p_app ORDER BY series COLLATE "C"
    LOOP
        UPDATE issue_series SET accepted_units = accepted_units - r.units
         WHERE issue_id = v_app.issue_id AND code = r.series;
    END LOOP;

    UPDATE pan_exposure SET amount_paise = amount_paise - v_app.amount_paise
     WHERE issue_id = v_app.issue_id AND category = v_app.category AND pan = v_app.pan;

    -- Issue row last. FOR SHARE conflicts with close's UPDATE, so a withdraw racing close is
    -- either fully before it or sees 'closed' here and rolls everything back.
    PERFORM 1 FROM issues WHERE id = v_app.issue_id AND status = 'open' FOR SHARE;
    IF NOT FOUND THEN
        RAISE EXCEPTION USING ERRCODE = 'NC409', MESSAGE = 'issue_closed';
    END IF;

    RETURN jsonb_build_object('kind', 'withdrawn', 'body', jsonb_build_object(
        'application_id', v_app.id,
        'issue_id',       v_app.issue_id,
        'client_code',    v_app.client_code,
        'pan_masked',     ncd_mask_pan(v_app.pan),
        'category',       v_app.category,
        'lines',          (SELECT jsonb_agg(jsonb_build_object('series', series, 'units', units) ORDER BY line_no)
                             FROM application_lines WHERE application_id = p_app),
        'total_units',    v_app.total_units,
        'amount_paise',   v_app.amount_paise,
        'sequence_no',    v_app.sequence_no,
        'status',         'withdrawn'
    ));
END;
$$;
