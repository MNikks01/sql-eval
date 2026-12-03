import express from "express";
import type pg from "pg";
import type { Config } from "./config.js";
import { bearerAuth, createBaseApp, finish, perMinute } from "./lib/http.js";
import { idempotency } from "./lib/idempotency.js";
import { createMetrics, type Metrics } from "./lib/metrics.js";
import { ApiKeyRepository } from "./modules/auth/repository.js";
import { DatasetRepository } from "./modules/datasets/repository.js";
import { datasetRoutes } from "./modules/datasets/routes.js";
import { DatasetService } from "./modules/datasets/service.js";
import { EvalRepository } from "./modules/evals/repository.js";
import { evalRoutes } from "./modules/evals/routes.js";
import { healthRoutes } from "./modules/health/routes.js";
import type { SandboxLimits } from "./modules/sandbox/sandbox.js";

export interface AppDeps {
  config: Pick<
    Config,
    | "LOG_LEVEL"
    | "RATE_LIMIT_PER_MINUTE"
    | "EVAL_RATE_LIMIT_PER_MINUTE"
    | "HEAVY_RATE_LIMIT_PER_MINUTE"
    | "TRUST_PROXY"
    | "CORS_ORIGINS"
    | "MAX_PAIRS_PER_DATASET"
  >;
  pool: pg.Pool;
  limits: SandboxLimits;
  /** True when an Anthropic key is set: question generation and Claude evals are available. */
  llmEnabled: boolean;
  metrics?: Metrics;
  /** True once shutdown has begun, so readiness fails while in-flight requests drain. */
  isShuttingDown?: () => boolean;
}

/** Composition root: wires modules together. HTTP lives in routes, logic in services, SQL in repositories. */
export function buildApp({ config, pool, limits, llmEnabled, metrics = createMetrics(), isShuttingDown = () => false }: AppDeps) {
  const app = createBaseApp({
    logLevel: config.LOG_LEVEL,
    trustProxy: config.TRUST_PROXY,
    corsOrigins: config.CORS_ORIGINS,
    httpDuration: metrics.httpDuration,
  });
  const keys = new ApiKeyRepository(pool);
  const authenticate = bearerAuth((k) => keys.findActiveId(k));
  const idem = idempotency(pool);
  const datasets = new DatasetRepository(pool, config.MAX_PAIRS_PER_DATASET);
  const perKey = (limit: number) => perMinute(limit, (_req, res) => `key:${res.locals.apiKeyId}`);

  app.use(healthRoutes({ metrics, isShuttingDown, ping: () => pool.query("SELECT 1") }));
  app.use(perMinute(config.RATE_LIMIT_PER_MINUTE));
  // Seed data for a dataset can be up to 1 MB of INSERTs.
  app.use(express.json({ limit: "2mb" }));
  app.use(
    datasetRoutes({
      repo: datasets,
      service: new DatasetService(limits),
      generationEnabled: llmEnabled,
      authenticate,
      idempotency: idem,
      heavyLimit: perKey(config.HEAVY_RATE_LIMIT_PER_MINUTE),
    }),
  );
  app.use(
    evalRoutes({
      repo: new EvalRepository(pool),
      datasets,
      claudeEnabled: llmEnabled,
      authenticate,
      idempotency: idem,
      evalLimit: perKey(config.EVAL_RATE_LIMIT_PER_MINUTE),
    }),
  );
  return finish(app);
}
