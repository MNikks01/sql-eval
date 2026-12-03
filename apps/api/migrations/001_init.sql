CREATE TABLE api_keys (
  id          bigserial PRIMARY KEY,
  name        text NOT NULL,
  key_hash    char(64) NOT NULL UNIQUE,
  created_at  timestamptz NOT NULL DEFAULT now(),
  revoked_at  timestamptz
);

-- A database to evaluate against: DuckDB DDL plus optional seed rows, both replayed into a fresh sandbox for every check.
CREATE TABLE datasets (
  id              bigserial PRIMARY KEY,
  api_key_id      bigint NOT NULL REFERENCES api_keys(id),
  name            text NOT NULL,
  ddl             text NOT NULL,
  seed            text NOT NULL DEFAULT '',
  query_log       jsonb NOT NULL DEFAULT '[]',
  schema_summary  text NOT NULL,
  public          boolean NOT NULL DEFAULT false,
  created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX datasets_owner_idx ON datasets (api_key_id, id DESC);
CREATE INDEX datasets_public_idx ON datasets (id DESC) WHERE public;

-- Question / gold SQL pairs. Every gold query was executed successfully in the sandbox before it was stored.
CREATE TABLE pairs (
  id          bigserial PRIMARY KEY,
  dataset_id  bigint NOT NULL REFERENCES datasets(id) ON DELETE CASCADE,
  question    text NOT NULL,
  gold_sql    text NOT NULL,
  source      text NOT NULL CHECK (source IN ('manual', 'generated')),
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (dataset_id, question)
);

-- Question-generation requests, claimed by workers with FOR UPDATE SKIP LOCKED.
CREATE TABLE generations (
  id            bigserial PRIMARY KEY,
  dataset_id    bigint NOT NULL REFERENCES datasets(id) ON DELETE CASCADE,
  requested     int NOT NULL CHECK (requested BETWEEN 1 AND 50),
  status        text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'running', 'done', 'failed')),
  attempts      int NOT NULL DEFAULT 0,
  run_after     timestamptz NOT NULL DEFAULT now(),
  locked_until  timestamptz,
  added         int,
  rejected      int,
  error         text,
  created_at    timestamptz NOT NULL DEFAULT now(),
  finished_at   timestamptz
);
CREATE INDEX generations_ready_idx ON generations (run_after, id) WHERE status = 'queued';
CREATE INDEX generations_stale_idx ON generations (locked_until) WHERE status = 'running';
CREATE INDEX generations_dataset_idx ON generations (dataset_id, id DESC);

-- One model scored on every pair of a dataset. kind 'claude' asks Claude for the SQL; 'submission' scores SQL the caller sent.
CREATE TABLE evals (
  id           bigserial PRIMARY KEY,
  dataset_id   bigint NOT NULL REFERENCES datasets(id) ON DELETE CASCADE,
  api_key_id   bigint NOT NULL REFERENCES api_keys(id),
  model        text NOT NULL,
  kind         text NOT NULL CHECK (kind IN ('claude', 'submission')),
  status       text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'done')),
  created_at   timestamptz NOT NULL DEFAULT now(),
  finished_at  timestamptz
);
CREATE INDEX evals_dataset_idx ON evals (dataset_id, id DESC);

-- The job queue: one row per (eval, pair). outcome is set once the predicted SQL has been executed and compared.
CREATE TABLE eval_items (
  id             bigserial PRIMARY KEY,
  eval_id        bigint NOT NULL REFERENCES evals(id) ON DELETE CASCADE,
  pair_id        bigint NOT NULL REFERENCES pairs(id) ON DELETE CASCADE,
  predicted_sql  text,
  status         text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'running', 'done', 'failed')),
  attempts       int NOT NULL DEFAULT 0,
  run_after      timestamptz NOT NULL DEFAULT now(),
  locked_until   timestamptz,
  outcome        text CHECK (outcome IN ('match', 'mismatch', 'error')),
  error          text,
  latency_ms     int,
  finished_at    timestamptz,
  UNIQUE (eval_id, pair_id)
);
CREATE INDEX eval_items_ready_idx ON eval_items (run_after, id) WHERE status = 'queued';
CREATE INDEX eval_items_stale_idx ON eval_items (locked_until) WHERE status = 'running';
CREATE INDEX eval_items_eval_idx ON eval_items (eval_id, outcome);
