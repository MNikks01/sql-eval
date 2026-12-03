import { z } from "zod";

export const NewEval = z.object({
  /** For a Claude eval, the Claude model id; for a submission, any label for the system that wrote the SQL. */
  model: z.string().regex(/^[\w.:/@-]{1,128}$/),
  /** Present: score this SQL (any model, run by the caller). Absent: ask Claude `model` for the SQL. */
  predictions: z
    .array(z.object({ pairId: z.number().int().positive(), sql: z.string().max(8_000) }))
    .min(1)
    .max(500)
    .refine((ps) => new Set(ps.map((p) => p.pairId)).size === ps.length, { message: "pairId must be unique" })
    .optional(),
});
export type NewEval = z.infer<typeof NewEval>;

export const Outcome = z.enum(["match", "mismatch", "error"]);
export type Outcome = z.infer<typeof Outcome>;

export const EvalSummary = z.object({
  id: z.number().int(),
  datasetId: z.number().int(),
  model: z.string(),
  kind: z.enum(["claude", "submission"]),
  status: z.enum(["queued", "done"]),
  total: z.number().int(),
  correct: z.number().int(),
  mismatched: z.number().int(),
  errors: z.number().int(),
  /** Items the worker gave up on (model unreachable); they count as wrong. */
  failed: z.number().int(),
  pending: z.number().int(),
  /** correct / total, over every pair in the dataset when the eval started. */
  accuracy: z.number().nullable(),
  latencyP50Ms: z.number().nullable(),
  createdAt: z.string(),
  finishedAt: z.string().nullable(),
});
export type EvalSummary = z.infer<typeof EvalSummary>;
