import { DuckDBInstance, StatementType, type DuckDBConnection, type Json } from "@duckdb/node-api";

/** The caller's SQL is at fault (syntax, wrong table, not a SELECT, too slow): not worth retrying. */
export class SandboxError extends Error {
  /** Thrown from a route, it becomes a 400 that shows this message. */
  readonly status = 400;
  readonly expose = true;
}

export interface QueryResult {
  columns: string[];
  rows: Json[][];
}

export interface SandboxLimits {
  timeoutMs: number;
  /** Results with more rows are rejected rather than compared on a prefix. */
  maxRows: number;
  memoryLimit: string;
}

export const defaultLimits: SandboxLimits = { timeoutMs: 5_000, maxRows: 10_000, memoryLimit: "256MB" };

export const sandboxLimits = (c: {
  SANDBOX_TIMEOUT_MS: number;
  SANDBOX_MAX_ROWS: number;
  SANDBOX_MEMORY_LIMIT: string;
}): SandboxLimits => ({
  timeoutMs: c.SANDBOX_TIMEOUT_MS,
  maxRows: c.SANDBOX_MAX_ROWS,
  memoryLimit: c.SANDBOX_MEMORY_LIMIT,
});

// No files, network, extensions or settings changes: user SQL only ever sees the in-memory tables it created.
const LOCKED_DOWN = {
  threads: "1",
  enable_external_access: "false",
  autoinstall_known_extensions: "false",
  autoload_known_extensions: "false",
  lock_configuration: "true",
};

const SETUP_TYPES = new Set([StatementType.CREATE, StatementType.INSERT]);

/**
 * A throwaway in-memory DuckDB holding one dataset. Each check gets a fresh one, so a query that mutates data
 * cannot affect the next comparison, and nothing outlives close().
 */
export class Sandbox {
  private constructor(
    private readonly instance: DuckDBInstance,
    private readonly conn: DuckDBConnection,
    private readonly limits: SandboxLimits,
  ) {}

  /** Creates the tables (DDL) and loads the rows (seed). Only CREATE and INSERT statements are allowed. */
  static async open(setup: { ddl: string; seed: string }, limits: SandboxLimits = defaultLimits): Promise<Sandbox> {
    const instance = await DuckDBInstance.create(":memory:", { ...LOCKED_DOWN, memory_limit: limits.memoryLimit });
    const conn = await instance.connect();
    const sandbox = new Sandbox(instance, conn, limits);
    try {
      for (const sql of [setup.ddl, setup.seed]) {
        if (!sql.trim()) continue;
        const statements = await sandbox.guard(() => conn.extractStatements(sql));
        for (let i = 0; i < statements.count; i++) {
          const prepared = await sandbox.guard(() => statements.prepare(i));
          if (!SETUP_TYPES.has(prepared.statementType))
            throw new SandboxError("schema and seed may only contain CREATE and INSERT statements");
          await sandbox.guard(() => prepared.run());
        }
      }
      return sandbox;
    } catch (err) {
      sandbox.close();
      throw err;
    }
  }

  /** Runs exactly one read-only query and returns its rows. */
  async query(sql: string): Promise<QueryResult> {
    const statements = await this.guard(() => this.conn.extractStatements(sql));
    if (statements.count !== 1) throw new SandboxError("expected exactly one SQL statement");
    const prepared = await this.guard(() => statements.prepare(0));
    if (prepared.statementType !== StatementType.SELECT) throw new SandboxError("only SELECT queries are allowed");
    const reader = await this.guard(() => prepared.runAndReadUntil(this.limits.maxRows + 1));
    if (reader.currentRowCount > this.limits.maxRows) throw new SandboxError(`result has more than ${this.limits.maxRows} rows`);
    return { columns: reader.columnNames(), rows: reader.getRowsJson() };
  }

  /** One line per table, e.g. `orders(id INTEGER, total DECIMAL(10,2))`, for prompts and the API. */
  async schemaSummary(): Promise<string> {
    const reader = await this.guard(() =>
      this.conn.runAndReadAll(
        `SELECT table_name || '(' || string_agg(column_name || ' ' || data_type, ', ' ORDER BY ordinal_position) || ')'
         FROM information_schema.columns WHERE table_schema = 'main' GROUP BY table_name ORDER BY table_name`,
      ),
    );
    return reader
      .getRowsJson()
      .map(([line]) => (typeof line === "string" ? line : ""))
      .join("\n");
  }

  close() {
    this.conn.closeSync();
    this.instance.closeSync();
  }

  /** Runs one DuckDB call under the time limit; any DuckDB error becomes a SandboxError with its message. */
  private async guard<T>(fn: () => Promise<T>): Promise<T> {
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      this.conn.interrupt();
    }, this.limits.timeoutMs);
    try {
      return await fn();
    } catch (err) {
      if (err instanceof SandboxError) throw err;
      if (timedOut) throw new SandboxError(`query took longer than ${this.limits.timeoutMs} ms`);
      throw new SandboxError(err instanceof Error ? err.message.slice(0, 500) : "query failed");
    } finally {
      clearTimeout(timer);
    }
  }
}

/** Opens a sandbox, runs fn, and always closes it. */
export async function withSandbox<T>(
  setup: { ddl: string; seed: string },
  limits: SandboxLimits,
  fn: (s: Sandbox) => Promise<T>,
): Promise<T> {
  const sandbox = await Sandbox.open(setup, limits);
  try {
    return await fn(sandbox);
  } finally {
    sandbox.close();
  }
}
