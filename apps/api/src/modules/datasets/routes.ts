import { Router, type RequestHandler } from "express";
import type { DatasetRepository } from "./repository.js";
import { IdParams, NewDataset, NewGeneration, NewPairs, PageQuery } from "./schemas.js";
import type { DatasetService } from "./service.js";

export interface DatasetRouteDeps {
  repo: DatasetRepository;
  service: DatasetService;
  generationEnabled: boolean;
  authenticate: RequestHandler;
  idempotency: RequestHandler;
  /** Per-key limit on routes that run the sandbox or call the model. */
  heavyLimit: RequestHandler;
}

/** Datasets, pairs and question generation, all scoped to the caller's API key. */
export function datasetRoutes(deps: DatasetRouteDeps): Router {
  const { repo } = deps;
  const router = Router();

  const owned: RequestHandler = async (req, res, next) => {
    const params = IdParams.safeParse(req.params);
    const dataset = params.success ? await repo.get(res.locals.apiKeyId!, params.data.id) : undefined;
    if (!dataset) return void res.status(404).json({ error: "Not found" });
    res.locals.datasetId = dataset.id;
    next();
  };

  router.post("/v1/datasets", deps.authenticate, deps.heavyLimit, deps.idempotency, async (req, res) => {
    const d = NewDataset.parse(req.body);
    const summary = await deps.service.describe(d);
    res.status(201).json(await repo.create(res.locals.apiKeyId!, d, summary));
  });

  router.get("/v1/datasets", deps.authenticate, async (req, res) => {
    const page = PageQuery.parse(req.query);
    res.json({ ...page, datasets: await repo.list(res.locals.apiKeyId!, page) });
  });

  router.get("/v1/datasets/:id", deps.authenticate, owned, async (_req, res) => {
    const { owner: _owner, ...dataset } = (await repo.get(res.locals.apiKeyId!, res.locals.datasetId!))!;
    res.json(dataset);
  });

  // Duplicate questions are skipped silently; `rejected` lists gold queries that failed or returned no rows.
  router.post("/v1/datasets/:id/pairs", deps.authenticate, deps.heavyLimit, owned, async (req, res) => {
    const { pairs } = NewPairs.parse(req.body);
    const id = res.locals.datasetId!;
    const checked = await deps.service.checkPairs(await repo.setup(id), pairs);
    const { added, full } = await repo.addPairs(id, checked.valid, "manual");
    res.status(201).json({ added, rejected: checked.rejected, full });
  });

  router.get("/v1/datasets/:id/pairs", deps.authenticate, owned, async (req, res) => {
    const page = PageQuery.parse(req.query);
    res.json({ ...page, pairs: await repo.listPairs(res.locals.datasetId!, page) });
  });

  router.post("/v1/datasets/:id/generations", deps.authenticate, deps.heavyLimit, owned, async (req, res) => {
    if (!deps.generationEnabled)
      return void res.status(400).json({ error: "Question generation needs ANTHROPIC_API_KEY; add pairs instead" });
    const { count } = NewGeneration.parse(req.body ?? {});
    res.status(202).json(await repo.createGeneration(res.locals.datasetId!, count));
  });

  router.get("/v1/generations/:id", deps.authenticate, async (req, res) => {
    const params = IdParams.safeParse(req.params);
    const generation = params.success ? await repo.getGeneration(res.locals.apiKeyId!, params.data.id) : undefined;
    if (!generation) return void res.status(404).json({ error: "Not found" });
    res.json(generation);
  });

  return router;
}
