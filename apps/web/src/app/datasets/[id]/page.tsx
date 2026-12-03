import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { apiGet, DatasetId, PublicDatasetSchema } from "@/lib/api";
import { ms, pct, ranked, wrongBreakdown } from "@/lib/report";

export const dynamic = "force-dynamic";

type Props = { params: Promise<{ id: string }> };

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const id = DatasetId.safeParse((await params).id);
  return { title: id.success ? `Dataset #${id.data}` : "Dataset not found" };
}

export default async function DatasetPage({ params }: Props) {
  const id = DatasetId.safeParse((await params).id);
  if (!id.success) notFound();
  const dataset = await apiGet(`/public/datasets/${id.data}`, PublicDatasetSchema);
  if (!dataset) notFound();
  const rows = ranked(dataset.leaderboard);

  return (
    <div className="space-y-10">
      <div className="space-y-1">
        <Link href="/" className="text-sm text-zinc-500 hover:underline">
          ← All datasets
        </Link>
        <h1 className="text-3xl font-semibold tracking-tight">{dataset.name}</h1>
        <p className="text-sm text-zinc-600 dark:text-zinc-400">
          {dataset.pairs} questions with executed gold SQL · DuckDB dialect · gold SQL is kept private
        </p>
      </div>

      <section className="space-y-3">
        <h2 className="text-lg font-semibold">Leaderboard</h2>
        <div className="overflow-x-auto rounded-lg border border-zinc-200 dark:border-zinc-800">
          <table className="w-full text-left text-sm">
            <thead className="bg-zinc-50 text-zinc-600 dark:bg-zinc-900 dark:text-zinc-400">
              <tr>
                <th className="px-4 py-3 font-medium">#</th>
                <th className="px-4 py-3 font-medium">Model</th>
                <th className="px-4 py-3 font-medium">Execution accuracy</th>
                <th className="px-4 py-3 text-right font-medium">Correct</th>
                <th className="px-4 py-3 font-medium">Misses</th>
                <th className="px-4 py-3 text-right font-medium">p50 model call</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-zinc-200 dark:divide-zinc-800">
              {rows.length === 0 && (
                <tr>
                  <td colSpan={6} className="px-4 py-8 text-center text-zinc-500">
                    No finished evals yet. Submit predictions with <code>POST /v1/datasets/{dataset.id}/evals</code>.
                  </td>
                </tr>
              )}
              {rows.map((r) => (
                <tr key={r.id}>
                  <td className="px-4 py-3 tabular-nums">{r.rank}</td>
                  <td className="px-4 py-3">
                    <span className="font-medium">{r.model}</span>{" "}
                    <span className="text-xs text-zinc-500">{r.kind === "claude" ? "run here" : "submitted"}</span>
                  </td>
                  <td className="px-4 py-3">
                    <div className="flex items-center gap-3">
                      <div
                        className="h-3 w-40 rounded bg-zinc-100 dark:bg-zinc-800"
                        role="meter"
                        aria-label={`${r.model} accuracy`}
                        aria-valuemin={0}
                        aria-valuemax={1}
                        aria-valuenow={r.accuracy ?? 0}
                      >
                        <div className="h-3 rounded bg-emerald-600 dark:bg-emerald-400" style={{ width: `${(r.accuracy ?? 0) * 100}%` }} />
                      </div>
                      <span className="tabular-nums">{pct(r.accuracy)}</span>
                    </div>
                  </td>
                  <td className="px-4 py-3 text-right tabular-nums">
                    {r.correct}/{r.total}
                  </td>
                  <td className="px-4 py-3 text-zinc-600 dark:text-zinc-400">{wrongBreakdown(r)}</td>
                  <td className="px-4 py-3 text-right tabular-nums">{ms(r.latencyP50Ms)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <p className="text-xs text-zinc-500">
          A prediction is correct when its result rows match the gold query&apos;s: same rows and column count, numbers compared to 6
          decimals, order checked only when the gold SQL sorts.
        </p>
      </section>

      <section className="space-y-3">
        <h2 className="text-lg font-semibold">Schema</h2>
        <pre className="overflow-x-auto rounded-lg border border-zinc-200 bg-zinc-50 p-4 text-xs dark:border-zinc-800 dark:bg-zinc-900">
          {dataset.schemaSummary}
        </pre>
      </section>
    </div>
  );
}
