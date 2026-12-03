import type { LeaderboardEntry } from "./api";

export const ms = (n: number | null) => (n === null ? "—" : n >= 1000 ? `${(n / 1000).toFixed(2)} s` : `${Math.round(n)} ms`);
export const pct = (n: number | null) => (n === null ? "—" : `${(n * 100).toFixed(1)}%`);

/** Leaderboard rows with a rank; evals with the same accuracy share a rank (1, 2, 2, 4). The API already sorts by accuracy. */
export function ranked(rows: LeaderboardEntry[]) {
  return rows.map((r, i) => {
    const first = rows.findIndex((o) => o.accuracy === r.accuracy);
    return { ...r, rank: (first === -1 ? i : first) + 1 };
  });
}

/** Wrong answers split by cause, so a reader can tell "wrong result" from "SQL did not run". */
export const wrongBreakdown = (r: LeaderboardEntry) => `${r.mismatched} wrong result · ${r.errors + r.failed} failed to run`;
