import { z } from "zod";

export const IdParams = z.object({ id: z.coerce.number().int().positive().max(Number.MAX_SAFE_INTEGER) });
export const PageQuery = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(20),
  offset: z.coerce.number().int().min(0).max(100_000).default(0),
});
export type PageQuery = z.infer<typeof PageQuery>;

export const NewDataset = z.object({
  name: z.string().trim().min(1).max(200),
  /** DuckDB CREATE statements. */
  ddl: z.string().min(1).max(200_000),
  /** DuckDB INSERT statements with sample rows; questions are checked against this data. */
  seed: z.string().max(1_000_000).default(""),
  /** Past queries against the real warehouse; they steer question generation towards what people actually ask. */
  queryLog: z.array(z.string().min(1).max(8_000)).max(200).default([]),
  /** Public datasets show their schema and leaderboard without a key, and anyone with a key can submit to them. */
  public: z.boolean().default(false),
});
export type NewDataset = z.infer<typeof NewDataset>;

export const NewPair = z.object({ question: z.string().trim().min(5).max(1_000), sql: z.string().trim().min(6).max(8_000) });
export type NewPair = z.infer<typeof NewPair>;
export const NewPairs = z.object({ pairs: z.array(NewPair).min(1).max(100) });

export const NewGeneration = z.object({ count: z.number().int().min(1).max(50).default(20) });

export const DatasetSummary = z.object({
  id: z.number().int(),
  name: z.string(),
  schemaSummary: z.string(),
  public: z.boolean(),
  pairs: z.number().int(),
  createdAt: z.string(),
});
export type DatasetSummary = z.infer<typeof DatasetSummary>;
