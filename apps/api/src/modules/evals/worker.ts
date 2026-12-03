import type { Metrics } from "../../lib/metrics.js";
import { backoffMs } from "../../lib/retry.js";
import { LlmError, type Llm } from "../llm/claude.js";
import { isOrdered, sameResult } from "../sandbox/compare.js";
import { SandboxError, withSandbox, type SandboxLimits } from "../sandbox/sandbox.js";
import type { ClaimedItem, EvalRepository } from "./repository.js";
import type { Outcome } from "./schemas.js";

export interface EvalWorkerDeps {
  repo: EvalRepository;
  llm: Llm;
  limits: SandboxLimits;
  metrics: Metrics;
  log: { error(obj: object, msg: string): void };
  maxAttempts: number;
  random?: () => number;
}

/**
 * Scores one item: gets the predicted SQL (from Claude, or as submitted), runs it and the gold SQL in a fresh
 * sandbox, and compares the rows. Retryable model failures go back on the queue with backoff; bad SQL is an
 * `error` outcome, which counts as wrong.
 */
export async function processItem(item: ClaimedItem, d: EvalWorkerDeps): Promise<void> {
  if (item.attempts > d.maxAttempts) return d.repo.fail(item, `gave up after ${d.maxAttempts} attempts`);

  let sql = item.predictedSql;
  if (sql === null && item.kind === "claude") {
    const started = performance.now();
    try {
      sql = await d.metrics.track("anthropic", () => d.llm.writeSql(item.model, { schema: item.schemaSummary, question: item.question }));
      d.metrics.llmCalls.inc({ purpose: "write_sql", status: "ok" });
      await d.repo.savePrediction(item.id, sql, Math.round(performance.now() - started));
    } catch (err) {
      const retry = err instanceof LlmError && err.retryable && item.attempts < d.maxAttempts;
      d.metrics.llmCalls.inc({ purpose: "write_sql", status: retry ? "retry" : "failed" });
      if (!(err instanceof LlmError)) d.log.error({ err, itemId: item.id }, "model call crashed");
      const message = err instanceof LlmError ? err.message : "unexpected error";
      return retry ? d.repo.retry(item.id, backoffMs(item.attempts, d.random), message) : d.repo.fail(item, message);
    }
  }

  let result: [Outcome, string | null];
  const end = d.metrics.sandboxDuration.startTimer();
  try {
    result = sql === null ? ["error", "no prediction submitted"] : await execute(item, sql, d.limits);
  } catch (err) {
    if (err instanceof SandboxError) {
      result = ["error", `dataset failed to load: ${err.message}`];
    } else {
      // Not the SQL's fault (DuckDB itself failed): retry like any other transient failure.
      d.log.error({ err, itemId: item.id }, "sandbox crashed");
      if (item.attempts < d.maxAttempts) return d.repo.retry(item.id, backoffMs(item.attempts, d.random), "sandbox failed");
      return d.repo.fail(item, "sandbox failed");
    }
  } finally {
    end();
  }
  d.metrics.items.inc({ kind: item.kind, outcome: result[0] });
  await d.repo.score(item, ...result);
}

async function execute(item: ClaimedItem, sql: string, limits: SandboxLimits): Promise<[Outcome, string | null]> {
  return withSandbox(item, limits, async (s) => {
    const run = async (query: string) => {
      try {
        return await s.query(query);
      } catch (err) {
        if (err instanceof SandboxError) return err;
        throw err;
      }
    };
    const gold = await run(item.goldSql);
    // Gold SQL ran when the pair was stored, so this only happens if the limits were tightened since.
    if (gold instanceof SandboxError) return ["error", `gold query failed: ${gold.message}`];
    const predicted = await run(sql);
    if (predicted instanceof SandboxError) return ["error", predicted.message];
    return sameResult(gold, predicted, isOrdered(item.goldSql)) ? ["match", null] : ["mismatch", null];
  });
}
