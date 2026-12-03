import { SandboxError, withSandbox, type SandboxLimits } from "../sandbox/sandbox.js";
import type { NewPair } from "./schemas.js";

export interface CheckedPairs {
  valid: NewPair[];
  rejected: { index: number; question: string; error: string }[];
}

/** Dataset rules that need the sandbox: the schema must load, and every gold query must run and return rows. */
export class DatasetService {
  constructor(private readonly limits: SandboxLimits) {}

  /** Loads the DDL and seed into a sandbox and returns the schema summary. Throws SandboxError if they do not load. */
  async describe(setup: { ddl: string; seed: string }): Promise<string> {
    return withSandbox(setup, this.limits, async (s) => {
      const summary = await s.schemaSummary();
      if (!summary) throw new SandboxError("the schema creates no tables");
      return summary;
    });
  }

  /**
   * Runs each gold query once. A pair is kept only if its query succeeds and returns at least one row: an empty gold
   * result would mark any query that returns nothing as correct.
   */
  async checkPairs(setup: { ddl: string; seed: string }, pairs: NewPair[]): Promise<CheckedPairs> {
    return withSandbox(setup, this.limits, async (s) => {
      const out: CheckedPairs = { valid: [], rejected: [] };
      for (const [index, pair] of pairs.entries()) {
        try {
          const result = await s.query(pair.sql);
          if (result.rows.length === 0) throw new SandboxError("gold query returns no rows");
          out.valid.push(pair);
        } catch (err) {
          if (!(err instanceof SandboxError)) throw err;
          out.rejected.push({ index, question: pair.question, error: err.message });
        }
      }
      return out;
    });
  }
}
