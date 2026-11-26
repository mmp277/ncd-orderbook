-- 001: core tables.
-- Every counter carries a CHECK constraint so that the database itself refuses to commit an
-- over-allotment or a negative balance, even if application code had a bug. The guarded
-- UPDATEs in 002 make sure we never actually hit these constraints on the happy path.

CREATE TABLE IF NOT EXISTS clients (
    client_code  text PRIMARY KEY,
    pan          text NOT NULL CHECK (pan ~ '^[A-Z]{5}[0-9]{4}[A-Z]$'),
    category     text NOT NULL CHECK (category IN ('I', 'II', 'III', 'IV')),
    created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS clients_pan_idx ON clients (pan);

CREATE TABLE IF NOT EXISTS issues (
    id                uuid PRIMARY KEY,
    name              text NOT NULL,
    face_value_paise  bigint NOT NULL CHECK (face_value_paise > 0),
    min_units         integer NOT NULL CHECK (min_units > 0),
    status            text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'closed')),
    -- FCFS sequence: bumped as the LAST lock of every accepting transaction, so it is issued
    -- in commit order. Close updates this same row, which makes close a hard line.
    last_seq          bigint NOT NULL DEFAULT 0,
    created_at        timestamptz NOT NULL DEFAULT clock_timestamp(),
    closed_at         timestamptz
);

CREATE TABLE IF NOT EXISTS issue_categories (
    issue_id             uuid NOT NULL REFERENCES issues (id),
    code                 text NOT NULL CHECK (code IN ('I', 'II', 'III', 'IV')),
    quota_units          integer NOT NULL CHECK (quota_units >= 0),
    accepted_units       integer NOT NULL DEFAULT 0,
    per_pan_limit_paise  bigint CHECK (per_pan_limit_paise IS NULL OR per_pan_limit_paise > 0),
    PRIMARY KEY (issue_id, code),
    CONSTRAINT category_never_over_allotted CHECK (accepted_units >= 0 AND accepted_units <= quota_units)
);

CREATE TABLE IF NOT EXISTS issue_series (
    issue_id        uuid NOT NULL REFERENCES issues (id),
    code            text NOT NULL,
    tenor_months    integer NOT NULL CHECK (tenor_months > 0),
    coupon_bps      integer NOT NULL CHECK (coupon_bps >= 0),
    frequency       text NOT NULL,
    cap_units       integer NOT NULL CHECK (cap_units >= 0),
    accepted_units  integer NOT NULL DEFAULT 0,
    PRIMARY KEY (issue_id, code),
    CONSTRAINT series_never_over_cap CHECK (accepted_units >= 0 AND accepted_units <= cap_units)
);

-- Open exposure per PAN (not per client code) for categories that have a per-PAN limit.
-- This row is the lock that serialises all client codes sharing one PAN.
CREATE TABLE IF NOT EXISTS pan_exposure (
    issue_id      uuid NOT NULL,
    category      text NOT NULL,
    pan           text NOT NULL,
    amount_paise  bigint NOT NULL CHECK (amount_paise >= 0),
    PRIMARY KEY (issue_id, category, pan)
);

CREATE TABLE IF NOT EXISTS applications (
    id               uuid PRIMARY KEY,
    issue_id         uuid NOT NULL,
    client_code      text NOT NULL,
    pan              text NOT NULL,
    category         text NOT NULL,
    total_units      integer NOT NULL CHECK (total_units > 0),
    amount_paise     bigint NOT NULL CHECK (amount_paise > 0),
    sequence_no      bigint NOT NULL,
    status           text NOT NULL CHECK (status IN ('accepted', 'withdrawn')),
    idempotency_key  text NOT NULL,
    accepted_at      timestamptz NOT NULL,
    withdrawn_at     timestamptz,
    CONSTRAINT applications_seq_unique UNIQUE (issue_id, sequence_no)
);
CREATE INDEX IF NOT EXISTS applications_issue_cat_idx ON applications (issue_id, category);

CREATE TABLE IF NOT EXISTS application_lines (
    application_id  uuid NOT NULL REFERENCES applications (id),
    series          text NOT NULL,
    units           integer NOT NULL CHECK (units > 0),
    line_no         integer NOT NULL,
    PRIMARY KEY (application_id, series)
);

-- Idempotency keys are scoped to the client code. The row is inserted inside the same
-- transaction that moves the counters, so the key and its effect commit (or vanish) together.
CREATE TABLE IF NOT EXISTS idempotency_keys (
    client_code     text NOT NULL,
    idem_key        text NOT NULL,
    request_hash    text NOT NULL,
    issue_id        uuid NOT NULL,
    application_id  uuid,
    response        jsonb,
    created_at      timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (client_code, idem_key)
);
