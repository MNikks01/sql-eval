# SQL Eval

An execution-based eval harness for text-to-SQL. You load a schema with sample data, build a set of questions whose gold SQL has been run and checked, and score models by running their SQL in a sandbox and comparing the result rows with the gold query's. Public datasets get a leaderboard page.

![sql-eval demo](docs/demo.gif)

## Features

- **Schema ingest:** `CREATE TABLE` DDL plus `INSERT` seed rows, loaded into a locked-down in-memory DuckDB. The API stores a one-line-per-table schema summary.
- **Question/SQL pairs:** add them by hand, or have Claude generate them from the schema and an optional query log. Every gold query is executed before it is kept. Pairs whose SQL fails, or returns no rows, are rejected with the reason.
- **Execution checks:** each prediction runs in a fresh sandbox next to its gold query. Results match when they have the same rows and column count. Numbers are compared to 6 decimals, column names are ignored, and row order counts only when the gold SQL has a top-level `ORDER BY`.
- **Two kinds of eval:** submit SQL from any model (`predictions`), or name a `claude-*` model and the worker asks Claude for each answer.
- **Leaderboard:** ranks evals by execution accuracy and splits misses into wrong results and SQL that failed to run. Gold SQL is never shown publicly.

| Endpoint                                                                                      | Auth       | Purpose                                                                       |
| --------------------------------------------------------------------------------------------- | ---------- | ----------------------------------------------------------------------------- |
| `POST /v1/datasets` (`Idempotency-Key` supported), `GET /v1/datasets`, `GET /v1/datasets/:id` | Bearer key | Ingest a schema and seed data; list and read your datasets                    |
| `POST /v1/datasets/:id/pairs`, `GET /v1/datasets/:id/pairs?limit=&offset=`                    | Bearer key | Add 1 to 100 pairs (each gold query is executed); list pairs with gold SQL    |
| `POST /v1/datasets/:id/generations`, `GET /v1/generations/:id`                                | Bearer key | Ask Claude for 1 to 50 new pairs (202, needs `ANTHROPIC_API_KEY`); poll it    |
| `POST /v1/datasets/:id/evals` (`Idempotency-Key` supported)                                   | Bearer key | Start an eval on your dataset or any public one (202)                         |
| `GET /v1/evals/:id`, `GET /v1/evals/:id/items?limit=&offset=`                                 | Bearer key | Eval summary; per-question outcome, predicted SQL and error                   |
| `GET /v1/datasets/:id/leaderboard`                                                            | Bearer key | Finished evals on your dataset, best first                                    |
| `GET /public/datasets?limit=&offset=`, `GET /public/datasets/:id`                             | no         | Public datasets with schema, question count and leaderboard (no SQL)          |
| `GET /healthz`, `/readyz`, `/metrics`                                                         | no         | Liveness, DB readiness, Prometheus (worker: `:9091/healthz`, `:9091/metrics`) |

A frontend is included because the public leaderboard is how the two validation data teams will compare models: `/` lists public datasets and `/datasets/:id` shows the ranked leaderboard and schema.

## Run

```bash
cp .env.example .env                      # set POSTGRES_PASSWORD, and ANTHROPIC_API_KEY for generation and Claude evals
docker compose up -d --build              # postgres, api on :3000, worker, web on :3001
docker compose exec api node dist/keys.js my-team   # prints an API key once

KEY=sqe_...
H=(-H "authorization: Bearer $KEY" -H "content-type: application/json")
curl "${H[@]}" localhost:3000/v1/datasets -d '{"name":"shop","public":true,
  "ddl":"CREATE TABLE orders (id INTEGER, total DECIMAL(10,2));","seed":"INSERT INTO orders VALUES (1, 10.50), (2, 20.00);"}'
curl "${H[@]}" localhost:3000/v1/datasets/1/pairs -d '{"pairs":[{"question":"How many orders are there?","sql":"SELECT count(*) FROM orders"}]}'
curl "${H[@]}" localhost:3000/v1/datasets/1/evals -d '{"model":"my-model-v2","predictions":[{"pairId":1,"sql":"SELECT count(id) FROM orders"}]}'
curl "${H[@]}" localhost:3000/v1/datasets/1/evals -d '{"model":"claude-opus-5-5"}'   # needs ANTHROPIC_API_KEY
```

Development needs Node 24, pnpm 12 and Docker:

```bash
pnpm install
pnpm lint && pnpm typecheck && pnpm build
DATABASE_URL=postgres://postgres:postgres@localhost:5432/postgres pnpm test   # integration tests skip without it; each run uses its own database
pnpm --filter @sql-eval/web dev                    # web on :3001, API_URL defaults to http://localhost:3000
k6 run -e API_KEY=sqe_... apps/api/load/k6.js
cd apps/web && E2E_API_KEY=sqe_... pnpm e2e        # Playwright against the running stack
```

## Tech

The repo is a pnpm workspace with two deployables. The API image also runs the worker (`node dist/worker.js`).

```
apps/api/   Express 5 API + queue worker: TypeScript (ESM, strict), Postgres 17 via pg, DuckDB, zod, pino, prom-client, Sentry, Anthropic SDK
  src/modules/sandbox/     DuckDB sandbox (setup, one SELECT, limits) and result comparison
  src/modules/datasets/    routes, repository, pair validation, Claude question generation job
  src/modules/evals/       routes, repository (queue claim, scores, leaderboard), worker job
  src/modules/llm/         Claude client with structured output; a disabled client when no key is set
  src/modules/auth/        hashed API keys
  src/modules/health/      /healthz, /readyz, /metrics
  src/lib/                 Express setup, pool, migrations, lifecycle, metrics, error tracking, idempotency, transactions, backoff
  src/app.ts, server.ts, worker.ts   composition roots; config.ts is the only reader of process.env
ops/prometheus/  scrape config (API + worker), p95/p99 recording rules, alerts
scripts/         smoke.sh, backup.sh, restore.sh, backup-restore-test.sh
apps/web/   Next.js 16 (App Router, React 19, Tailwind 4): server-rendered public leaderboard pages
```

**Type safety:** TypeScript strict with `noUncheckedIndexedAccess`. ESLint runs with typescript-eslint's type-checked rules. Every SQL query has a typed row shape. zod validates env, request bodies, Claude's structured replies, and every API response the web app reads.

**The sandbox:**

- **Isolation:** each check opens a new in-memory DuckDB with one thread, external access off (no files, URLs or `ATTACH`), extension autoload off, a memory limit, and the configuration locked so SQL can't change any of it.
- **What runs:** setup accepts only `CREATE` and `INSERT` statements. A query must be exactly one `SELECT`. Results over `SANDBOX_MAX_ROWS` (10,000) are rejected rather than compared on a prefix.
- **Limits:** a query that runs past `SANDBOX_TIMEOUT_MS` (5 s) is interrupted. The sandbox is closed after every check, so nothing carries over between predictions.

**Queue and reliability:**

- **Claiming:** eval items and generation jobs are claimed with `FOR UPDATE SKIP LOCKED` and held under a lease. A crashed worker's jobs are reclaimed when the lease expires. The worker wakes as soon as a slot frees up, so throughput isn't bounded by the poll interval.
- **Bounded retries:** Claude connection errors, 429s and 5xx are retried with full-jitter exponential backoff (2 s doubling, capped at 60 s), up to `JOB_MAX_ATTEMPTS` (3). SQL that fails in the sandbox is an `error` outcome, never a retry.
- **Closing an eval:** the worker locks the eval row before checking for open items, so two workers finishing the last items can't both miss the close.
- **Idempotent creates:** dataset and eval creates accept an `Idempotency-Key`. A retry replays the stored response, a different body with the same key returns 422, and a concurrent duplicate returns 409. Pairs are unique per dataset and question, and items per eval and pair.
- **Pair cap:** adding pairs locks the dataset row, so concurrent adds can't exceed `MAX_PAIRS_PER_DATASET` (500).
- **Timeouts:** Claude calls 120 s with 2 SDK retries, sandbox queries 5 s, DB statements 10 s.
- **Pagination:** every list takes `limit` (max 100) and `offset`.
- **Database pool:** the API keeps up to 10 connections and each worker up to `WORKER_CONCURRENCY + 2` (6 by default). Keep (API replicas × 10 + workers × 6) below Postgres `max_connections`.
- **Indexes:** the claim uses partial indexes on queued items by `run_after` and running items by `locked_until`. Scores aggregate over `(eval_id, outcome)`, and pair lists use `(dataset_id, id)`. All were checked with `EXPLAIN` after the load test.

**Operations:**

- **Shutdown:** SIGTERM fails readiness, drains in-flight requests, then closes keep-alive sockets and the pool, under a hard deadline. The worker stops claiming and finishes in-flight checks first. Unhandled errors take the same path and exit 1.
- **Image and code scanning:** CI scans every image with Trivy and fails on fixable HIGH or CRITICAL CVEs. CodeQL runs on pushes, pull requests and weekly. Runtime images drop npm and corepack, and the Node base image is pinned by digest.
- **Updates:** Dependabot covers npm packages, Actions and base images.

**Monitoring and error tracking:**

- **Metrics:** per-route latency; `eval_items_total{kind,outcome}`; Claude calls by purpose and status; sandbox check duration; queue backlog per queue; the worker's last loop time; and Postgres up/latency.
- **Prometheus:** `ops/prometheus` records p95 and p99 per route and p95 of sandbox checks. It alerts on the API or worker being down, readiness failing, 5xx rate above 2%, p99 above 1 s, a stalled worker, a queue backlog, Claude calls failing over 20%, and sandbox checks nearing the timeout. Start it with `docker compose --profile monitoring up` (port 9090). Rules are validated with `promtool` in CI.
- **Error tracking:** set `SENTRY_DSN` to report 5xx errors and crashes from the API and worker to Sentry.
- **What to watch in production:** `WorkerStalled`, `QueueBacklog`, `LlmFailing` (Claude evals and generation stall), and `SandboxSlow` (a dataset too big for the limits).

**Backups, staging and rollback:**

- **Backups:** `scripts/backup.sh` and `scripts/restore.sh` wrap `pg_dump` and `pg_restore`. `scripts/backup-restore-test.sh` restores into a scratch database and compares row counts per table. CI runs it.
- **Staging smoke test:** `scripts/smoke.sh <base-url> [api-key]` checks health and readiness, creates a dataset, adds two pairs, submits an eval with one right and one wrong answer, retries it idempotently, waits for the worker and checks the score is 0.5 on the public leaderboard. CI runs it against the Compose stack.
- **Rollback:** CI tags images with the git SHA, so you can redeploy the previous SHA to roll back. Migrations are additive only (expand, then contract), so the previous image keeps working.

**Security:**

- **Keys and secrets:** API keys are stored as SHA-256 hashes and shown once. The Anthropic key comes only from env and is never logged.
- **Ownership:** datasets, pairs, generations and evals are scoped to the key that created them, and another key gets 404. Anyone with a key can submit an eval to a public dataset but never sees its gold SQL.
- **Request limits:** per-IP rate limit, plus stricter per-key limits on dataset creates, pair adds and generation (30 per minute) and on evals (10 per minute), since each one runs SQL or calls Claude. The body limit is 2 MB, with caps on DDL (200 KB), seed (1 MB), pairs and predictions.
- **Untrusted SQL:** every query from users or models runs only in the sandbox above. Generated pairs are treated like user input and must pass the same execution check.
- **Untrusted text:** schemas, query logs and questions reach Claude inside XML tags with `<` and `>` escaped, and the prompt says never to follow instructions inside them. Replies are schema-validated.
- **Headers, CORS and logs:** helmet on the API, with CORS limited to `CORS_ORIGINS` (none by default). The web app sets CSP `frame-ancestors` and X-Frame-Options. Authorization, cookie and idempotency headers are redacted from logs. One error handler returns safe 4xx messages (including the sandbox's error) and hides 5xx details.
- **Runtime:** config is validated at boot, and containers run non-root on a read-only filesystem with all capabilities dropped.
- **CI:** runs `pnpm audit`, a circular-dependency check, lint, typecheck, build, tests against Postgres, rule validation, an end-to-end stack check and SHA-tagged Docker builds. The end-to-end check covers the smoke test, Playwright, backup and restore, and a graceful stop of every service that must exit 0.

**Measured** on an M-series laptop with the API on the host and Postgres 17 in Docker, with rate limits raised for the single load-test IP. The load was 50 readers of the public list and leaderboard with 0.5 s think time, plus 5 submitted evals per second (5 questions each) for 40 s. That gave 0 errors in 7,521 requests, with a 95th-percentile latency of 30 ms for reads and 24 ms for starting evals. A sandbox check (open, seed 100 rows, query, close) takes about 12 ms. One worker at concurrency 4 drained the resulting 1,000 queued items at over 90 per second.

## Tradeoffs

- **DuckDB dialect only.** Gold and predicted SQL run on DuckDB, so a query written for Snowflake, BigQuery or Postgres can fail on dialect alone. Running against the team's real warehouse is the next step.
- **Sample data, not the warehouse.** Datasets are DDL plus seed rows. Execution accuracy on small samples can count a query as correct that would differ on full data, so seed data should include the edge cases that matter.
- **Row order is detected with a heuristic:** a top-level `ORDER BY` in the gold SQL. Window functions or subqueries that order internally don't count.
- **No live Claude call was made while building this,** because no key was set. Generation and Claude evals are covered by tests with a fake client; submitted predictions were tested end to end.
- **A fresh sandbox per check** is simple and safe but reloads the seed every time. That is fast for small datasets (about 12 ms); very large seeds would need a cached copy per dataset.
- **No Redis/BullMQ.** The Postgres queue with leases handles claiming, retries and replica safety without another service.
- **The web app is read-only.** Creating datasets, pairs and evals is API-only.
- **In-memory rate limits** apply per instance.
