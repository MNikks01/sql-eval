import { describe, expect, it } from "vitest";
import type { LeaderboardEntry } from "@/lib/api";
import { ms, pct, ranked, wrongBreakdown } from "@/lib/report";

const entry = (id: number, accuracy: number | null): LeaderboardEntry => ({
  id,
  model: `m${id}`,
  kind: "submission",
  status: "done",
  total: 10,
  correct: 0,
  mismatched: 2,
  errors: 1,
  failed: 1,
  accuracy,
  latencyP50Ms: null,
  finishedAt: null,
});

describe("report helpers", () => {
  it("formats values", () => {
    expect(ms(null)).toBe("—");
    expect(ms(250.4)).toBe("250 ms");
    expect(ms(1500)).toBe("1.50 s");
    expect(pct(0.8)).toBe("80.0%");
    expect(pct(null)).toBe("—");
  });

  it("gives tied accuracies the same rank", () => {
    expect(ranked([entry(1, 0.9), entry(2, 0.8), entry(3, 0.8), entry(4, 0.5)]).map((r) => r.rank)).toEqual([1, 2, 2, 4]);
  });

  it("splits misses into wrong results and SQL that failed to run", () => {
    expect(wrongBreakdown(entry(1, 0.6))).toBe("2 wrong result · 2 failed to run");
  });
});
