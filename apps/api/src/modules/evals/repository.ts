import type pg from "pg";
import { transaction } from "../../lib/tx.js";
import type { PageQuery } from "../datasets/schemas.js";
import type { EvalSummary, NewEval, Outcome } from "./schemas.js";

interface EvalRow {
  id: string;
  dataset_id: string;
  model: string;
  kind: "claude" | "submission";
  status: "queued" | "done";
  created_at: Date;
  finished_at: Date | null;
  total: number;
  correct: number;
  mismatched: number;
  errors: number;
  failed: number;
  pending: number;
  latency_p50: number | null;
}

interface ItemRow {
  id: string;
  pair_id: string;
  question: string;
  predicted_sql: string | null;
  status: string;
  outcome: Outcome | null;
  error: string | null;
  latency_ms: number | null;
}

interface ClaimRow {
  id: string;
  eval_id: string;
  attempts: number;
  kind: "claude" | "submission";
  model: string;
  predicted_sql: string | null;
  question: string;
  gold_sql: string;
  ddl: string;
  seed: string;
  schema_summary: string;
}

export interface ClaimedItem {
  id: number;
  evalId: number;
  attempts: number;
  kind: "claude" | "submission";
  model: string;
  predictedSql: string | null;
  question: string;
  goldSql: string;
  ddl: string;
  seed: string;
  schemaSummary: string;
}

// Counts are per eval; the latency is the model's time to write SQL, so it is null for submissions.
const EVAL_COLUMNS = `e.id, e.dataset_id, e.model, e.kind, e.status, e.created_at, e.finished_at,
  count(i.id)::int AS total,
  count(*) FILTER (WHERE i.outcome = 'match')::int AS correct,
  count(*) FILTER (WHERE i.outcome = 'mismatch')::int AS mismatched,
  count(*) FILTER (WHERE i.outcome = 'error')::int AS errors,
  count(*) FILTER (WHERE i.status = 'failed')::int AS failed,
  count(*) FILTER (WHERE i.status IN ('queued', 'running'))::int AS pending,
  percentile_cont(0.5) WITHIN GROUP (ORDER BY i.latency_ms) AS latency_p50`;

const toEval = (r: EvalRow): EvalSummary => ({
  id: Number(r.id),
  datasetId: Number(r.dataset_id),
  model: r.model,
  kind: r.kind,
  status: r.status,
  total: r.total,
  correct: r.correct,
  mismatched: r.mismatched,
  errors: r.errors,
  failed: r.failed,
  pending: r.pending,
  accuracy: r.total ? Number((r.correct / r.total).toFixed(4)) : null,
  latencyP50Ms: r.latency_p50 === null ? null : Math.round(r.latency_p50),
  createdAt: r.created_at.toISOString(),
  finishedAt: r.finished_at?.toISOString() ?? null,
});

export type CreateResult = { id: number; items: number } | { error: string };

/** Evals and their items. The items table is the job queue the workers drain. */
export class EvalRepository {
  constructor(private readonly pool: pg.Pool) {}

  /**
   * Creates an eval with one item per pair in the dataset, in one transaction. For a submission, each item carries
   * the submitted SQL; a pair with no prediction is scored as an error, so skipping hard questions does not help.
   */
  async create(owner: number, datasetId: number, e: NewEval): Promise<CreateResult> {
    return transaction(this.pool, async (client) => {
      const predictions = JSON.stringify(e.predictions ?? []);
      const counts = await client.query<{ pairs: number; known: number }>(
        `SELECT count(*)::int AS pairs, count(s."pairId")::int AS known
         FROM pairs p LEFT JOIN jsonb_to_recordset($2::jsonb) AS s("pairId" bigint, sql text) ON s."pairId" = p.id
         WHERE p.dataset_id = $1`,
        [datasetId, predictions],
      );
      const { pairs, known } = counts.rows[0]!;
      if (pairs === 0) return { error: "the dataset has no pairs yet" };
      if (e.predictions && known !== e.predictions.length) return { error: "predictions name pairs that are not in this dataset" };
      const { rows } = await client.query<{ id: string }>(
        "INSERT INTO evals (dataset_id, api_key_id, model, kind) VALUES ($1, $2, $3, $4) RETURNING id",
        [datasetId, owner, e.model, e.predictions ? "submission" : "claude"],
      );
      const id = Number(rows[0]!.id);
      const items = await client.query(
        `INSERT INTO eval_items (eval_id, pair_id, predicted_sql)
         SELECT $1, p.id, s.sql FROM pairs p LEFT JOIN jsonb_to_recordset($3::jsonb) AS s("pairId" bigint, sql text) ON s."pairId" = p.id
         WHERE p.dataset_id = $2 ORDER BY p.id`,
        [id, datasetId, predictions],
      );
      return { id, items: items.rowCount ?? 0 };
    });
  }

  /** The eval if `caller` created it or owns its dataset. */
  async get(caller: number, id: number): Promise<EvalSummary | undefined> {
    const { rows } = await this.pool.query<EvalRow>(
      `SELECT ${EVAL_COLUMNS} FROM evals e JOIN datasets d ON d.id = e.dataset_id LEFT JOIN eval_items i ON i.eval_id = e.id
       WHERE e.id = $1 AND (e.api_key_id = $2 OR d.api_key_id = $2) GROUP BY e.id`,
      [id, caller],
    );
    return rows[0] ? toEval(rows[0]) : undefined;
  }

  async items(evalId: number, page: PageQuery) {
    const { rows } = await this.pool.query<ItemRow>(
      `SELECT i.id, i.pair_id, p.question, i.predicted_sql, i.status, i.outcome, i.error, i.latency_ms
       FROM eval_items i JOIN pairs p ON p.id = i.pair_id WHERE i.eval_id = $1 ORDER BY i.pair_id LIMIT $2 OFFSET $3`,
      [evalId, page.limit, page.offset],
    );
    return rows.map((r) => ({
      id: Number(r.id),
      pairId: Number(r.pair_id),
      question: r.question,
      predictedSql: r.predicted_sql,
      status: r.status,
      outcome: r.outcome,
      error: r.error,
      latencyMs: r.latency_ms,
    }));
  }

  /** Finished evals on a dataset, best accuracy first. */
  async leaderboard(datasetId: number, limit = 50): Promise<EvalSummary[]> {
    const { rows } = await this.pool.query<EvalRow>(
      `SELECT ${EVAL_COLUMNS} FROM evals e LEFT JOIN eval_items i ON i.eval_id = e.id
       WHERE e.dataset_id = $1 AND e.status = 'done' GROUP BY e.id
       ORDER BY count(*) FILTER (WHERE i.outcome = 'match')::float8 / greatest(count(i.id), 1) DESC, e.id LIMIT $2`,
      [datasetId, limit],
    );
    return rows.map(toEval);
  }

  /** Leases due items, plus any whose lease expired (a worker died); SKIP LOCKED keeps workers from double-claiming. */
  async claim(limit: number, leaseMs: number): Promise<ClaimedItem[]> {
    const { rows } = await this.pool.query<ClaimRow>(
      `WITH due AS (
         SELECT id FROM eval_items
         WHERE (status = 'queued' AND run_after <= now()) OR (status = 'running' AND locked_until < now())
         ORDER BY id LIMIT $1 FOR UPDATE SKIP LOCKED
       )
       UPDATE eval_items i SET status = 'running', attempts = i.attempts + 1, locked_until = now() + make_interval(secs => $2::float8 / 1000)
       FROM due, evals e, pairs p, datasets d
       WHERE i.id = due.id AND e.id = i.eval_id AND p.id = i.pair_id AND d.id = e.dataset_id
       RETURNING i.id, i.eval_id, i.attempts, e.kind, e.model, i.predicted_sql, p.question, p.gold_sql, d.ddl, d.seed, d.schema_summary`,
      [limit, leaseMs],
    );
    return rows.map((r) => ({
      id: Number(r.id),
      evalId: Number(r.eval_id),
      attempts: r.attempts,
      kind: r.kind,
      model: r.model,
      predictedSql: r.predicted_sql,
      question: r.question,
      goldSql: r.gold_sql,
      ddl: r.ddl,
      seed: r.seed,
      schemaSummary: r.schema_summary,
    }));
  }

  /** Keeps the model's SQL, so a retry after a sandbox hiccup does not pay for the model call again. */
  async savePrediction(itemId: number, sql: string, latencyMs: number) {
    await this.pool.query("UPDATE eval_items SET predicted_sql = $2, latency_ms = $3 WHERE id = $1 AND status = 'running'", [
      itemId,
      sql,
      latencyMs,
    ]);
  }

  async retry(itemId: number, delayMs: number, error: string) {
    await this.pool.query(
      `UPDATE eval_items SET status = 'queued', locked_until = NULL, error = $3, run_after = now() + make_interval(secs => $2::float8 / 1000)
       WHERE id = $1 AND status = 'running'`,
      [itemId, delayMs, error],
    );
  }

  async score(item: ClaimedItem, outcome: Outcome, error: string | null) {
    await this.finish(item, (client) =>
      client.query(
        `UPDATE eval_items SET status = 'done', locked_until = NULL, outcome = $2, error = $3, finished_at = now()
         WHERE id = $1 AND status = 'running'`,
        [item.id, outcome, error],
      ),
    );
  }

  async fail(item: ClaimedItem, error: string) {
    await this.finish(item, (client) =>
      client.query(
        "UPDATE eval_items SET status = 'failed', locked_until = NULL, error = $2, finished_at = now() WHERE id = $1 AND status = 'running'",
        [item.id, error],
      ),
    );
  }

  async backlog(): Promise<number> {
    const { rows } = await this.pool.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM eval_items WHERE status IN ('queued', 'running')",
    );
    return rows[0]!.n;
  }

  /**
   * Records an item's final state and closes the eval when it was the last one. The eval row is locked first so two
   * workers finishing the last two items at once cannot both miss the other's update.
   */
  private async finish(item: ClaimedItem, update: (client: pg.PoolClient) => Promise<unknown>) {
    await transaction(this.pool, async (client) => {
      await client.query("SELECT 1 FROM evals WHERE id = $1 FOR UPDATE", [item.evalId]);
      await update(client);
      await client.query(
        `UPDATE evals SET status = 'done', finished_at = now()
         WHERE id = $1 AND status = 'queued' AND NOT EXISTS (SELECT 1 FROM eval_items WHERE eval_id = $1 AND status IN ('queued', 'running'))`,
        [item.evalId],
      );
    });
  }
}
