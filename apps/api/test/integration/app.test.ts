import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { buildApp, type AppDeps } from "../../src/app.js";
import { createMetrics } from "../../src/lib/metrics.js";
import { migrate } from "../../src/lib/migrate.js";
import { ApiKeyRepository } from "../../src/modules/auth/repository.js";
import { processGeneration } from "../../src/modules/datasets/generation.js";
import { DatasetRepository } from "../../src/modules/datasets/repository.js";
import { DatasetService } from "../../src/modules/datasets/service.js";
import { EvalRepository } from "../../src/modules/evals/repository.js";
import { processItem, type EvalWorkerDeps } from "../../src/modules/evals/worker.js";
import { LlmError, type GeneratedPair, type Llm } from "../../src/modules/llm/claude.js";
import { defaultLimits } from "../../src/modules/sandbox/sandbox.js";
import { inject } from "../inject.js";

const adminUrl = process.env.DATABASE_URL;
const dbName = `sqleval_test_${process.pid}_${Date.now()}`;
const silent = { warn() {}, error() {} };
const config: AppDeps["config"] = {
  LOG_LEVEL: "silent",
  RATE_LIMIT_PER_MINUTE: 1000,
  EVAL_RATE_LIMIT_PER_MINUTE: 1000,
  HEAVY_RATE_LIMIT_PER_MINUTE: 1000,
  TRUST_PROXY: false,
  CORS_ORIGINS: [],
  MAX_PAIRS_PER_DATASET: 8,
};

const shop = {
  name: "shop",
  ddl: `CREATE TABLE customers (id INTEGER PRIMARY KEY, name VARCHAR, country VARCHAR);
        CREATE TABLE orders (id INTEGER PRIMARY KEY, customer_id INTEGER, total DECIMAL(10,2), placed DATE);`,
  seed: `INSERT INTO customers VALUES (1, 'Ana', 'PT'), (2, 'Bo', 'SE'), (3, 'Chen', 'PT');
         INSERT INTO orders VALUES (1, 1, 10.50, '2026-01-02'), (2, 1, 4.50, '2026-01-03'), (3, 2, 7.00, '2026-02-01');`,
  queryLog: ["SELECT country, count(*) FROM customers GROUP BY country"],
};

const gold = [
  { question: "How many customers are there?", sql: "SELECT count(*) FROM customers" },
  { question: "How many customers are in each country?", sql: "SELECT country, count(*) FROM customers GROUP BY country" },
  { question: "List order ids from newest to oldest", sql: "SELECT id FROM orders ORDER BY placed DESC" },
  { question: "What is the total revenue?", sql: "SELECT sum(total) FROM orders" },
  {
    question: "Who placed an order in February 2026?",
    sql: "SELECT DISTINCT c.name FROM customers c JOIN orders o ON o.customer_id = c.id WHERE o.placed >= DATE '2026-02-01'",
  },
];

describe.skipIf(!adminUrl)("text-to-SQL eval API, queue and leaderboard (Postgres)", () => {
  let admin: pg.Pool;
  let pool: pg.Pool;
  let app: ReturnType<typeof buildApp>;
  let evals: EvalRepository;
  let datasets: DatasetRepository;
  let key: string;
  let otherKey: string;
  let writeSqlCalls = 0;
  let writeSqlDown = false;
  let generated: GeneratedPair[] = [];
  const llm: Llm = {
    enabled: true,
    generatePairs: () => Promise.resolve(generated),
    writeSql(_model, { question }) {
      writeSqlCalls++;
      if (writeSqlDown) return Promise.reject(new LlmError("model rate limited", true));
      // A "model" that knows the answers except for the revenue question.
      const hit = gold.find((g) => g.question === question);
      return Promise.resolve(question.includes("revenue") ? "SELECT max(total) FROM orders" : (hit?.sql ?? "SELECT 1"));
    },
  };
  const auth = (k: string) => ({ authorization: `Bearer ${k}` });
  const post = (url: string, payload: object, k = key, headers: Record<string, string> = {}) =>
    inject(app, { method: "POST", url, headers: { ...auth(k), ...headers }, payload });
  const get = (url: string, k = key) => inject(app, { url, headers: auth(k) });
  const evalDeps = (over: Partial<EvalWorkerDeps> = {}): EvalWorkerDeps => ({
    repo: evals,
    llm,
    limits: defaultLimits,
    metrics: createMetrics(),
    log: silent,
    maxAttempts: 3,
    random: () => 0,
    ...over,
  });
  /** Runs the worker in-process until both queues are empty. */
  const drain = async (deps = evalDeps()) => {
    for (let i = 0; i < 50; i++) {
      const gens = await datasets.claimGenerations(5, 60_000);
      await Promise.all(
        gens.map((g) =>
          processGeneration(g, {
            repo: datasets,
            service: new DatasetService(defaultLimits),
            llm,
            metrics: createMetrics(),
            log: silent,
            maxAttempts: 3,
            random: () => 0,
          }),
        ),
      );
      const items = await evals.claim(10, 60_000);
      if (!items.length && !gens.length) return;
      await Promise.all(items.map((item) => processItem(item, deps)));
    }
    throw new Error("queue did not drain");
  };
  const newDataset = async (extra: object = {}, k = key): Promise<number> => {
    const res = await post("/v1/datasets", { ...shop, ...extra }, k);
    expect(res.statusCode).toBe(201);
    return Number(res.json().id);
  };
  const withPairs = async (extra: object = {}, k = key) => {
    const id = await newDataset(extra, k);
    expect((await post(`/v1/datasets/${id}/pairs`, { pairs: gold }, k)).json()).toMatchObject({ added: 5, rejected: [] });
    const pairs = (await get(`/v1/datasets/${id}/pairs`, k)).json().pairs as { id: number; question: string }[];
    const pairId = (q: string) => pairs.find((p) => p.question.startsWith(q))!.id;
    return { id, pairId };
  };

  beforeAll(async () => {
    admin = new pg.Pool({ connectionString: adminUrl });
    await admin.query(`CREATE DATABASE ${dbName}`);
    const url = new URL(adminUrl!);
    url.pathname = `/${dbName}`;
    pool = new pg.Pool({ connectionString: url.toString() });
    // DROP DATABASE ... WITH (FORCE) in afterAll kills any backend still open; don't let that crash the run.
    for (const p of [admin, pool]) p.on("error", () => {});
    expect(await migrate(pool)).toEqual(["001_init.sql", "002_idempotency.sql", "003_pairs_dataset_idx.sql"]);
    const keys = new ApiKeyRepository(pool);
    key = await keys.create("test");
    otherKey = await keys.create("other");
    evals = new EvalRepository(pool);
    datasets = new DatasetRepository(pool, config.MAX_PAIRS_PER_DATASET);
    app = buildApp({ config, pool, limits: defaultLimits, llmEnabled: true });
  });

  afterAll(async () => {
    await pool?.end();
    if (admin) {
      const db = admin;
      const connected = async () =>
        (await db.query<{ n: number }>("SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = $1", [dbName])).rows[0]?.n;
      await vi.waitFor(async () => expect(await connected()).toBe(0));
    }
    await admin?.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await admin?.end();
  });

  it("reports health, readiness and metrics", async () => {
    expect((await inject(app, "/healthz")).statusCode).toBe(200);
    expect((await inject(app, "/readyz")).json()).toEqual({ status: "ready" });
    expect((await inject(app, "/metrics")).body).toContain("http_request_duration_seconds");
  });

  it("requires a valid key and rejects schemas that do not load", async () => {
    expect((await inject(app, { method: "POST", url: "/v1/datasets", payload: shop })).statusCode).toBe(401);
    expect((await post("/v1/datasets", shop, "sqe_wrong")).statusCode).toBe(401);
    expect((await post("/v1/datasets", { name: "x" })).statusCode).toBe(400);
    const syntax = await post("/v1/datasets", { name: "x", ddl: "CREATE TABLE (" });
    expect(syntax.statusCode).toBe(400);
    expect(syntax.json().error).toMatch(/syntax/i);
    expect((await post("/v1/datasets", { name: "x", ddl: "CREATE TABLE t (a INT)", seed: "DELETE FROM t" })).json()).toEqual({
      error: "schema and seed may only contain CREATE and INSERT statements",
    });
    expect((await post("/v1/datasets", { name: "x", ddl: "CREATE TABLE t AS SELECT * FROM read_csv('/etc/passwd')" })).statusCode).toBe(
      400,
    );
    const res = await inject(app, {
      method: "POST",
      url: "/v1/datasets",
      headers: { ...auth(key), "content-type": "application/json" },
      payload: "{",
    });
    expect(res.json()).toEqual({ error: "Invalid JSON body" });
  });

  it("ingests a schema, describes it, and scopes it to its key", async () => {
    const id = await newDataset();
    const ds = (await get(`/v1/datasets/${id}`)).json();
    expect(ds).toMatchObject({ name: "shop", public: false, pairs: 0 });
    expect(ds.schemaSummary).toContain("orders(id INTEGER, customer_id INTEGER, total DECIMAL(10,2), placed DATE)");
    expect((await get(`/v1/datasets/${id}`, otherKey)).statusCode).toBe(404);
    expect((await get("/v1/datasets", otherKey)).json().datasets.map((d: { id: number }) => d.id)).not.toContain(id);
  });

  it("keeps only pairs whose gold SQL runs and returns rows, skips duplicates, and caps the dataset", async () => {
    const id = await newDataset();
    const res = await post(`/v1/datasets/${id}/pairs`, {
      pairs: [
        gold[0],
        { question: "Broken query here", sql: "SELECT nope FROM customers" },
        { question: "Customers from Mars?", sql: "SELECT * FROM customers WHERE country = 'MARS'" },
        { question: "Delete everything please", sql: "DELETE FROM customers" },
      ],
    });
    expect(res.statusCode).toBe(201);
    const body = res.json();
    expect(body.added).toBe(1);
    expect(body.rejected.map((r: { index: number; error: string }) => [r.index, r.error])).toEqual([
      [1, expect.stringMatching(/nope/)],
      [2, "gold query returns no rows"],
      [3, "only SELECT queries are allowed"],
    ]);
    expect((await post(`/v1/datasets/${id}/pairs`, { pairs: gold })).json()).toMatchObject({ added: 4 });
    const extra = Array.from({ length: 5 }, (_, i) => ({
      question: `How many orders above ${i}?`,
      sql: `SELECT count(*) FROM orders WHERE total > ${i}`,
    }));
    expect((await post(`/v1/datasets/${id}/pairs`, { pairs: extra })).json()).toMatchObject({ added: 3, full: true });
    expect((await post(`/v1/datasets/${id}/pairs`, { pairs: gold }, otherKey)).statusCode).toBe(404);
  });

  it("scores submitted SQL by execution and ranks it on the leaderboard", async () => {
    const { id, pairId } = await withPairs();
    const res = await post(`/v1/datasets/${id}/evals`, {
      model: "my-model-v1",
      predictions: [
        { pairId: pairId("How many customers are there"), sql: "SELECT count(id) AS n FROM customers" },
        { pairId: pairId("How many customers are in"), sql: "SELECT country, count(*) FROM customers GROUP BY 1 ORDER BY 2" },
        { pairId: pairId("List order ids"), sql: "SELECT id FROM orders ORDER BY placed" },
        { pairId: pairId("What is the total"), sql: "SELECT sum(totl) FROM orders" },
      ],
    });
    expect(res.statusCode).toBe(202);
    expect(res.json()).toMatchObject({ items: 5, status: "queued" });
    const evalId = Number(res.json().id);
    await drain();

    const summary = (await get(`/v1/evals/${evalId}`)).json();
    expect(summary).toMatchObject({ status: "done", kind: "submission", total: 5, correct: 2, mismatched: 1, errors: 2, accuracy: 0.4 });
    const items = (await get(`/v1/evals/${evalId}/items`)).json().items as { outcome: string; error: string | null }[];
    expect(items.map((i) => i.outcome)).toEqual(["match", "match", "mismatch", "error", "error"]);
    expect(items[3]!.error).toMatch(/totl/);
    expect(items[4]!.error).toBe("no prediction submitted");
    expect((await get(`/v1/datasets/${id}/leaderboard`)).json().evals[0]).toMatchObject({ id: evalId, accuracy: 0.4 });
    expect((await get(`/v1/evals/${evalId}`, otherKey)).statusCode).toBe(404);
  });

  it("evaluates a Claude model, retrying a rate-limited call, and records its latency", async () => {
    const { id } = await withPairs();
    writeSqlDown = true;
    const evalId = Number((await post(`/v1/datasets/${id}/evals`, { model: "claude-test" })).json().id);
    const first = await evals.claim(10, 60_000);
    await Promise.all(first.map((item) => processItem(item, evalDeps())));
    expect((await get(`/v1/evals/${evalId}`)).json()).toMatchObject({ status: "queued", pending: 5 });
    writeSqlDown = false;
    const before = writeSqlCalls;
    await pool.query("UPDATE eval_items SET run_after = now() WHERE eval_id = $1", [evalId]);
    await drain();
    expect(writeSqlCalls - before).toBe(5);
    const summary = (await get(`/v1/evals/${evalId}`)).json();
    expect(summary).toMatchObject({ status: "done", kind: "claude", correct: 4, mismatched: 1, accuracy: 0.8 });
    expect(summary.latencyP50Ms).toEqual(expect.any(Number));
  });

  it("refuses Claude evals for other models, empty datasets and unknown pairs", async () => {
    const id = await newDataset();
    expect((await post(`/v1/datasets/${id}/evals`, { model: "claude-test" })).json()).toEqual({ error: "the dataset has no pairs yet" });
    const { id: full, pairId } = await withPairs();
    expect((await post(`/v1/datasets/${full}/evals`, { model: "gpt-x" })).statusCode).toBe(400);
    expect((await post(`/v1/datasets/${full}/evals`, { model: "m", predictions: [{ pairId: 999_999, sql: "SELECT 1" }] })).json()).toEqual({
      error: "predictions name pairs that are not in this dataset",
    });
    const dup = { model: "m", predictions: [1, 1].map(() => ({ pairId: pairId("How many customers are there"), sql: "SELECT 1" })) };
    expect((await post(`/v1/datasets/${full}/evals`, dup)).statusCode).toBe(400);
    const offline = buildApp({ config, pool, limits: defaultLimits, llmEnabled: false });
    const res = await inject(offline, {
      method: "POST",
      url: `/v1/datasets/${full}/evals`,
      headers: auth(key),
      payload: { model: "claude-test" },
    });
    expect(res.json()).toEqual({ error: "Claude evals need ANTHROPIC_API_KEY; submit predictions instead" });
    const gen = await inject(offline, { method: "POST", url: `/v1/datasets/${full}/generations`, headers: auth(key), payload: {} });
    expect(gen.statusCode).toBe(400);
  });

  it("generates questions, keeping only SQL that runs and is new", async () => {
    const { id } = await withPairs();
    generated = [
      { question: "How many orders were placed in January 2026?", sql: "SELECT count(*) FROM orders WHERE placed < DATE '2026-02-01'" },
      { question: "Which product sold most?", sql: "SELECT name FROM products" },
      { question: gold[0]!.question, sql: gold[0]!.sql },
    ];
    const res = await post(`/v1/datasets/${id}/generations`, { count: 3 });
    expect(res.statusCode).toBe(202);
    await drain();
    expect((await get(`/v1/generations/${res.json().id}`)).json()).toMatchObject({ status: "done", added: 1, rejected: 1 });
    const pairs = (await get(`/v1/datasets/${id}/pairs?limit=100`)).json().pairs as { source: string }[];
    expect(pairs.filter((p) => p.source === "generated")).toHaveLength(1);
    expect((await get(`/v1/generations/${res.json().id}`, otherKey)).statusCode).toBe(404);
  });

  it("replays an eval retried with the same Idempotency-Key", async () => {
    const { id } = await withPairs();
    const body = { model: "claude-test" };
    const a = await post(`/v1/datasets/${id}/evals`, body, key, { "idempotency-key": "eval-key-1" });
    const b = await post(`/v1/datasets/${id}/evals`, body, key, { "idempotency-key": "eval-key-1" });
    expect(b.json()).toEqual(a.json());
    expect((await post(`/v1/datasets/${id}/evals`, { model: "claude-other" }, key, { "idempotency-key": "eval-key-1" })).statusCode).toBe(
      422,
    );
    await drain();
  });

  it("publishes public datasets with their leaderboard but never gold SQL, and takes submissions from other keys", async () => {
    const priv = await newDataset();
    const { id, pairId } = await withPairs({ public: true, name: "public shop" });
    const list = (await inject(app, "/public/datasets")).json().datasets.map((d: { id: number }) => d.id);
    expect(list).toContain(id);
    expect(list).not.toContain(priv);
    expect((await inject(app, `/public/datasets/${priv}`)).statusCode).toBe(404);

    const sub = await post(
      `/v1/datasets/${id}/evals`,
      { model: "outsider", predictions: [{ pairId: pairId("How many customers are there"), sql: "SELECT 3" }] },
      otherKey,
    );
    expect(sub.statusCode).toBe(202);
    expect(
      (await post(`/v1/datasets/${priv}/evals`, { model: "x", predictions: [{ pairId: 1, sql: "SELECT 1" }] }, otherKey)).statusCode,
    ).toBe(404);
    expect((await get(`/v1/datasets/${id}/pairs`, otherKey)).statusCode).toBe(404);
    await drain();

    const pub = await inject(app, `/public/datasets/${id}`);
    expect(pub.json()).toMatchObject({ name: "public shop", pairs: 5, leaderboard: [{ model: "outsider", correct: 1, total: 5 }] });
    expect(pub.body).not.toContain("SELECT");
    expect(pub.json()).not.toHaveProperty("owner");
  });

  it("lets concurrent workers claim disjoint items and closes the eval exactly once", async () => {
    const { id } = await withPairs();
    const evalId = Number((await post(`/v1/datasets/${id}/evals`, { model: "claude-test" })).json().id);
    const [a, b] = await Promise.all([evals.claim(3, 60_000), evals.claim(3, 60_000)]);
    const ids = [...a, ...b].map((i) => i.id);
    expect(new Set(ids).size).toBe(ids.length);
    await Promise.all([...a, ...b].map((item) => processItem(item, evalDeps())));
    await drain();
    const { rows } = await pool.query<{ status: string }>("SELECT status FROM evals WHERE id = $1", [evalId]);
    expect(rows[0]!.status).toBe("done");
  });

  it("reclaims an item whose worker died and gives up after the attempt limit", async () => {
    const { id } = await withPairs();
    const evalId = Number((await post(`/v1/datasets/${id}/evals`, { model: "claude-test" })).json().id);
    const claimed = await evals.claim(10, 60_000);
    expect(claimed.length).toBe(5);
    await pool.query("UPDATE eval_items SET locked_until = now() - interval '1 second', attempts = 3 WHERE eval_id = $1", [evalId]);
    const again = await evals.claim(10, 60_000);
    expect(again.map((i) => i.attempts)).toEqual([4, 4, 4, 4, 4]);
    await Promise.all(again.map((item) => processItem(item, evalDeps())));
    expect((await get(`/v1/evals/${evalId}`)).json()).toMatchObject({ status: "done", failed: 5, correct: 0, accuracy: 0 });
  });

  it("limits how fast one key can start evals", async () => {
    const { id } = await withPairs();
    const strict = buildApp({ config: { ...config, EVAL_RATE_LIMIT_PER_MINUTE: 2 }, pool, limits: defaultLimits, llmEnabled: true });
    const start = (k: string) =>
      inject(strict, { method: "POST", url: `/v1/datasets/${id}/evals`, headers: auth(k), payload: { model: "claude-test" } });
    expect((await start(key)).statusCode).toBe(202);
    expect((await start(key)).statusCode).toBe(202);
    expect((await start(key)).statusCode).toBe(429);
    await drain();
  });
});
