import type { Metrics } from "../../lib/metrics.js";
import { backoffMs } from "../../lib/retry.js";
import { LlmError, type Llm } from "../llm/claude.js";
import type { ClaimedGeneration, DatasetRepository } from "./repository.js";
import type { DatasetService } from "./service.js";

export interface GenerationDeps {
  repo: DatasetRepository;
  service: DatasetService;
  llm: Llm;
  metrics: Metrics;
  log: { error(obj: object, msg: string): void };
  maxAttempts: number;
  random?: () => number;
}

/**
 * Asks the model for question / SQL pairs, then keeps only those whose SQL runs in the sandbox and returns rows.
 * The model's SQL is treated as untrusted input like any other.
 */
export async function processGeneration(gen: ClaimedGeneration, d: GenerationDeps): Promise<void> {
  if (gen.attempts > d.maxAttempts) return d.repo.finishGeneration(gen.id, { error: `gave up after ${d.maxAttempts} attempts` });
  try {
    const avoid = await d.repo.questions(gen.datasetId);
    const pairs = await d.metrics.track("anthropic", () =>
      d.llm.generatePairs({ schema: gen.schemaSummary, queryLog: gen.queryLog, avoid, count: gen.requested }),
    );
    d.metrics.llmCalls.inc({ purpose: "generate", status: "ok" });
    const checked = await d.service.checkPairs(gen, pairs.slice(0, gen.requested));
    const { added } = await d.repo.addPairs(gen.datasetId, checked.valid, "generated");
    await d.repo.finishGeneration(gen.id, { added, rejected: checked.rejected.length });
  } catch (err) {
    if (!(err instanceof LlmError)) d.log.error({ err, generationId: gen.id }, "generation crashed");
    const retry = err instanceof LlmError ? err.retryable && gen.attempts < d.maxAttempts : gen.attempts < d.maxAttempts;
    d.metrics.llmCalls.inc({ purpose: "generate", status: retry ? "retry" : "failed" });
    const message = err instanceof LlmError ? err.message : "unexpected error";
    if (retry) await d.repo.retryGeneration(gen.id, backoffMs(gen.attempts, d.random), message);
    else await d.repo.finishGeneration(gen.id, { error: message });
  }
}
