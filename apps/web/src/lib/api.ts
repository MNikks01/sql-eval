import { z } from "zod";

const ApiUrl = z.string().url().default("http://localhost:3000");

export const DatasetId = z.coerce.number().int().positive().max(Number.MAX_SAFE_INTEGER);

const Dataset = z.object({
  id: z.number(),
  name: z.string(),
  schemaSummary: z.string(),
  public: z.boolean(),
  pairs: z.number(),
  createdAt: z.string(),
});

export const LeaderboardEntry = z.object({
  id: z.number(),
  model: z.string(),
  kind: z.enum(["claude", "submission"]),
  status: z.enum(["queued", "done"]),
  total: z.number(),
  correct: z.number(),
  mismatched: z.number(),
  errors: z.number(),
  failed: z.number(),
  accuracy: z.number().nullable(),
  latencyP50Ms: z.number().nullable(),
  finishedAt: z.string().nullable(),
});

export const PublicDatasetsSchema = z.object({ datasets: z.array(Dataset) });
export const PublicDatasetSchema = Dataset.extend({ leaderboard: z.array(LeaderboardEntry) });

export type LeaderboardEntry = z.infer<typeof LeaderboardEntry>;
export type PublicDataset = z.infer<typeof PublicDatasetSchema>;

export const apiBase = () => ApiUrl.parse(process.env.API_URL);

/** Server-side GET validated against the contract above, so API drift fails here, not as a broken page. Null on 404. */
export async function apiGet<T>(path: string, schema: z.ZodType<T>, fetchImpl: typeof fetch = fetch): Promise<T | null> {
  const res = await fetchImpl(new URL(path, apiBase()), { cache: "no-store", signal: AbortSignal.timeout(5_000) });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`API ${res.status} for ${path}`);
  return schema.parse(await res.json());
}
