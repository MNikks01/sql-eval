import Link from "next/link";
import { apiGet, PublicDatasetsSchema } from "@/lib/api";

export const dynamic = "force-dynamic";

export default async function DatasetsPage() {
  const data = await apiGet("/public/datasets?limit=50", PublicDatasetsSchema);
  const datasets = data?.datasets ?? [];
  return (
    <div className="space-y-8">
      <section className="space-y-2">
        <h1 className="text-3xl font-semibold tracking-tight">Text-to-SQL leaderboards</h1>
        <p className="max-w-2xl text-zinc-600 dark:text-zinc-400">
          Each dataset is a schema with sample data and questions whose gold SQL has been executed and checked. Models are scored by running
          their SQL in a sandbox and comparing the result rows with the gold query&apos;s, not by matching the SQL text.
        </p>
      </section>
      <div className="overflow-x-auto rounded-lg border border-zinc-200 dark:border-zinc-800">
        <table className="w-full text-left text-sm">
          <thead className="bg-zinc-50 text-zinc-600 dark:bg-zinc-900 dark:text-zinc-400">
            <tr>
              <th className="px-4 py-3 font-medium">Dataset</th>
              <th className="px-4 py-3 font-medium">Tables</th>
              <th className="px-4 py-3 text-right font-medium">Questions</th>
              <th className="px-4 py-3 text-right font-medium">Created (UTC)</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-zinc-200 dark:divide-zinc-800">
            {datasets.length === 0 && (
              <tr>
                <td colSpan={4} className="px-4 py-8 text-center text-zinc-500">
                  No public datasets yet. Create one with <code>POST /v1/datasets</code> and <code>&quot;public&quot;: true</code>.
                </td>
              </tr>
            )}
            {datasets.map((d) => (
              <tr key={d.id} className="hover:bg-zinc-50 dark:hover:bg-zinc-900">
                <td className="px-4 py-3">
                  <Link href={`/datasets/${d.id}`} className="font-medium underline-offset-4 hover:underline">
                    {d.name}
                  </Link>
                </td>
                <td className="px-4 py-3 text-zinc-600 dark:text-zinc-400">
                  {d.schemaSummary
                    .split("\n")
                    .map((line) => line.split("(")[0])
                    .join(", ")}
                </td>
                <td className="px-4 py-3 text-right tabular-nums">{d.pairs}</td>
                <td className="px-4 py-3 text-right tabular-nums">{d.createdAt.slice(0, 16).replace("T", " ")}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
