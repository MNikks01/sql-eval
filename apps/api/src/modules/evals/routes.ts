import { Router, type RequestHandler } from "express";
import type { DatasetRepository } from "../datasets/repository.js";
import { IdParams, PageQuery } from "../datasets/schemas.js";
import type { EvalRepository } from "./repository.js";
import { NewEval } from "./schemas.js";

export interface EvalRouteDeps {
  repo: EvalRepository;
  datasets: DatasetRepository;
  claudeEnabled: boolean;
  authenticate: RequestHandler;
  idempotency: RequestHandler;
  evalLimit: RequestHandler;
}

/** Evals on a dataset, their per-question results, and the public leaderboards. */
export function evalRoutes(deps: EvalRouteDeps): Router {
  const { repo, datasets } = deps;
  const router = Router();

  // Anyone with a key may evaluate against their own datasets and against public ones.
  router.post("/v1/datasets/:id/evals", deps.authenticate, deps.evalLimit, deps.idempotency, async (req, res) => {
    const params = IdParams.safeParse(req.params);
    const dataset = params.success ? await datasets.get(res.locals.apiKeyId!, params.data.id, "owner_or_public") : undefined;
    if (!dataset) return void res.status(404).json({ error: "Not found" });
    const e = NewEval.parse(req.body);
    if (!e.predictions) {
      if (!deps.claudeEnabled)
        return void res.status(400).json({ error: "Claude evals need ANTHROPIC_API_KEY; submit predictions instead" });
      if (!e.model.startsWith("claude-"))
        return void res.status(400).json({ error: "Only claude-* models are called directly; submit predictions for other models" });
    }
    const created = await repo.create(res.locals.apiKeyId!, dataset.id, e);
    if ("error" in created) return void res.status(400).json({ error: created.error });
    res.status(202).json({ id: created.id, items: created.items, status: "queued" });
  });

  router.get("/v1/datasets/:id/leaderboard", deps.authenticate, async (req, res) => {
    const params = IdParams.safeParse(req.params);
    const dataset = params.success ? await datasets.get(res.locals.apiKeyId!, params.data.id, "owner_or_public") : undefined;
    if (!dataset) return void res.status(404).json({ error: "Not found" });
    res.json({ datasetId: dataset.id, evals: await repo.leaderboard(dataset.id) });
  });

  router.get("/v1/evals/:id", deps.authenticate, async (req, res) => {
    const params = IdParams.safeParse(req.params);
    const e = params.success ? await repo.get(res.locals.apiKeyId!, params.data.id) : undefined;
    if (!e) return void res.status(404).json({ error: "Not found" });
    res.json(e);
  });

  router.get("/v1/evals/:id/items", deps.authenticate, async (req, res) => {
    const params = IdParams.safeParse(req.params);
    const e = params.success ? await repo.get(res.locals.apiKeyId!, params.data.id) : undefined;
    if (!e) return void res.status(404).json({ error: "Not found" });
    const page = PageQuery.parse(req.query);
    res.json({ ...page, items: await repo.items(e.id, page) });
  });

  // Public: schema, pair count and leaderboard. Gold SQL and predictions stay private.
  router.get("/public/datasets", async (req, res) => {
    const page = PageQuery.parse(req.query);
    res.json({ ...page, datasets: await datasets.listPublic(page) });
  });

  router.get("/public/datasets/:id", async (req, res) => {
    const params = IdParams.safeParse(req.params);
    const found = params.success ? await datasets.get(null, params.data.id, "public") : undefined;
    if (!found) return void res.status(404).json({ error: "Not found" });
    const { owner: _owner, ...dataset } = found;
    res.json({ ...dataset, leaderboard: await repo.leaderboard(dataset.id) });
  });

  return router;
}
