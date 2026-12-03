import type pg from "pg";
import { transaction } from "../../lib/tx.js";
import type { DatasetSummary, NewDataset, NewPair, PageQuery } from "./schemas.js";

interface DatasetRow {
  id: string;
  name: string;
  schema_summary: string;
  public: boolean;
  pairs: number;
  created_at: Date;
}

interface PairRow {
  id: string;
  question: string;
  gold_sql: string;
  source: "manual" | "generated";
  created_at: Date;
}

interface GenerationRow {
  id: string;
  dataset_id: string;
  requested: number;
  status: "queued" | "running" | "done" | "failed";
  attempts: number;
  added: number | null;
  rejected: number | null;
  error: string | null;
  created_at: Date;
  finished_at: Date | null;
}

interface ClaimedGenerationRow {
  id: string;
  dataset_id: string;
  requested: number;
  attempts: number;
  ddl: string;
  seed: string;
  schema_summary: string;
  query_log: string[];
}

export interface Setup {
  ddl: string;
  seed: string;
  schemaSummary: string;
}

export interface ClaimedGeneration extends Setup {
  id: number;
  datasetId: number;
  requested: number;
  attempts: number;
  queryLog: string[];
}

const DATASET_COLUMNS = `d.id, d.name, d.schema_summary, d.public, d.created_at,
  (SELECT count(*)::int FROM pairs p WHERE p.dataset_id = d.id) AS pairs`;

const toDataset = (r: DatasetRow): DatasetSummary => ({
  id: Number(r.id),
  name: r.name,
  schemaSummary: r.schema_summary,
  public: r.public,
  pairs: r.pairs,
  createdAt: r.created_at.toISOString(),
});

const toGeneration = (r: GenerationRow) => ({
  id: Number(r.id),
  datasetId: Number(r.dataset_id),
  requested: r.requested,
  status: r.status,
  attempts: r.attempts,
  added: r.added,
  rejected: r.rejected,
  error: r.error,
  createdAt: r.created_at.toISOString(),
  finishedAt: r.finished_at?.toISOString() ?? null,
});

export type Access = "owner" | "public" | "owner_or_public";

/** Datasets, their question / SQL pairs and question-generation jobs. */
export class DatasetRepository {
  constructor(
    private readonly pool: pg.Pool,
    private readonly maxPairs: number,
  ) {}

  async create(owner: number, d: NewDataset, schemaSummary: string): Promise<DatasetSummary> {
    const { rows } = await this.pool.query<DatasetRow>(
      `INSERT INTO datasets (api_key_id, name, ddl, seed, query_log, schema_summary, public) VALUES ($1, $2, $3, $4, $5, $6, $7)
       RETURNING id, name, schema_summary, public, created_at, 0 AS pairs`,
      [owner, d.name, d.ddl, d.seed, JSON.stringify(d.queryLog), schemaSummary, d.public],
    );
    return toDataset(rows[0]!);
  }

  async list(owner: number, page: PageQuery) {
    const { rows } = await this.pool.query<DatasetRow>(
      `SELECT ${DATASET_COLUMNS} FROM datasets d WHERE d.api_key_id = $1 ORDER BY d.id DESC LIMIT $2 OFFSET $3`,
      [owner, page.limit, page.offset],
    );
    return rows.map(toDataset);
  }

  async listPublic(page: PageQuery) {
    const { rows } = await this.pool.query<DatasetRow>(
      `SELECT ${DATASET_COLUMNS} FROM datasets d WHERE d.public ORDER BY d.id DESC LIMIT $1 OFFSET $2`,
      [page.limit, page.offset],
    );
    return rows.map(toDataset);
  }

  /** The dataset if `caller` may see it: its owner, or anyone when it is public and access allows that. */
  async get(caller: number | null, id: number, access: Access = "owner") {
    const { rows } = await this.pool.query<DatasetRow & { api_key_id: string }>(
      `SELECT ${DATASET_COLUMNS}, d.api_key_id FROM datasets d
       WHERE d.id = $1 AND CASE $3::text
         WHEN 'owner' THEN d.api_key_id = $2
         WHEN 'public' THEN d.public
         ELSE d.api_key_id = $2 OR d.public END`,
      [id, caller, access],
    );
    const row = rows[0];
    return row ? { ...toDataset(row), owner: Number(row.api_key_id) } : undefined;
  }

  async setup(id: number): Promise<Setup> {
    const { rows } = await this.pool.query<{ ddl: string; seed: string; schema_summary: string }>(
      "SELECT ddl, seed, schema_summary FROM datasets WHERE id = $1",
      [id],
    );
    const r = rows[0]!;
    return { ddl: r.ddl, seed: r.seed, schemaSummary: r.schema_summary };
  }

  /**
   * Stores pairs whose gold SQL already ran in the sandbox. Duplicate questions are skipped, and the dataset row is
   * locked so concurrent adds cannot push it past the pair cap.
   */
  async addPairs(datasetId: number, pairs: NewPair[], source: "manual" | "generated"): Promise<{ added: number; full: boolean }> {
    return transaction(this.pool, async (client) => {
      await client.query("SELECT 1 FROM datasets WHERE id = $1 FOR UPDATE", [datasetId]);
      const { rows } = await client.query<{ n: number }>("SELECT count(*)::int AS n FROM pairs WHERE dataset_id = $1", [datasetId]);
      const room = Math.max(0, this.maxPairs - rows[0]!.n);
      const batch = pairs.slice(0, room);
      if (!batch.length) return { added: 0, full: pairs.length > 0 };
      const inserted = await client.query(
        `INSERT INTO pairs (dataset_id, question, gold_sql, source)
         SELECT $1, p.question, p.sql, $3 FROM jsonb_to_recordset($2::jsonb) AS p(question text, sql text)
         ON CONFLICT (dataset_id, question) DO NOTHING`,
        [datasetId, JSON.stringify(batch), source],
      );
      return { added: inserted.rowCount ?? 0, full: batch.length < pairs.length };
    });
  }

  async listPairs(datasetId: number, page: PageQuery) {
    const { rows } = await this.pool.query<PairRow>(
      "SELECT id, question, gold_sql, source, created_at FROM pairs WHERE dataset_id = $1 ORDER BY id LIMIT $2 OFFSET $3",
      [datasetId, page.limit, page.offset],
    );
    return rows.map((r) => ({
      id: Number(r.id),
      question: r.question,
      sql: r.gold_sql,
      source: r.source,
      createdAt: r.created_at.toISOString(),
    }));
  }

  /** Existing questions, so generation does not repeat them. */
  async questions(datasetId: number, limit = 200): Promise<string[]> {
    const { rows } = await this.pool.query<{ question: string }>(
      "SELECT question FROM pairs WHERE dataset_id = $1 ORDER BY id DESC LIMIT $2",
      [datasetId, limit],
    );
    return rows.map((r) => r.question);
  }

  async createGeneration(datasetId: number, requested: number) {
    const { rows } = await this.pool.query<GenerationRow>("INSERT INTO generations (dataset_id, requested) VALUES ($1, $2) RETURNING *", [
      datasetId,
      requested,
    ]);
    return toGeneration(rows[0]!);
  }

  async getGeneration(owner: number, id: number) {
    const { rows } = await this.pool.query<GenerationRow>(
      `SELECT g.* FROM generations g JOIN datasets d ON d.id = g.dataset_id WHERE g.id = $1 AND d.api_key_id = $2`,
      [id, owner],
    );
    return rows[0] ? toGeneration(rows[0]) : undefined;
  }

  /** Leases due generation jobs, plus any whose lease expired; SKIP LOCKED keeps workers from claiming the same one. */
  async claimGenerations(limit: number, leaseMs: number): Promise<ClaimedGeneration[]> {
    const { rows } = await this.pool.query<ClaimedGenerationRow>(
      `WITH due AS (
         SELECT id FROM generations
         WHERE (status = 'queued' AND run_after <= now()) OR (status = 'running' AND locked_until < now())
         ORDER BY id LIMIT $1 FOR UPDATE SKIP LOCKED
       )
       UPDATE generations g SET status = 'running', attempts = g.attempts + 1, locked_until = now() + make_interval(secs => $2::float8 / 1000)
       FROM due, datasets d
       WHERE g.id = due.id AND d.id = g.dataset_id
       RETURNING g.id, g.dataset_id, g.requested, g.attempts, d.ddl, d.seed, d.schema_summary, d.query_log`,
      [limit, leaseMs],
    );
    return rows.map((r) => ({
      id: Number(r.id),
      datasetId: Number(r.dataset_id),
      requested: r.requested,
      attempts: r.attempts,
      ddl: r.ddl,
      seed: r.seed,
      schemaSummary: r.schema_summary,
      queryLog: r.query_log,
    }));
  }

  async retryGeneration(id: number, delayMs: number, error: string) {
    await this.pool.query(
      `UPDATE generations SET status = 'queued', locked_until = NULL, error = $3, run_after = now() + make_interval(secs => $2::float8 / 1000)
       WHERE id = $1 AND status = 'running'`,
      [id, delayMs, error],
    );
  }

  async finishGeneration(id: number, result: { added: number; rejected: number } | { error: string }) {
    const ok = "added" in result;
    await this.pool.query(
      `UPDATE generations SET status = $2, locked_until = NULL, added = $3, rejected = $4, error = $5, finished_at = now()
       WHERE id = $1 AND status = 'running'`,
      [id, ok ? "done" : "failed", ok ? result.added : null, ok ? result.rejected : null, ok ? null : result.error],
    );
  }

  async generationBacklog(): Promise<number> {
    const { rows } = await this.pool.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM generations WHERE status IN ('queued', 'running')",
    );
    return rows[0]!.n;
  }
}
