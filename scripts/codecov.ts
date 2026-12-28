/**
 * What a run may say about Codecov: a failed read (`null`) is a gap, never a
 * value.
 *
 * Pure — no network, no database, no secrets — so `daily-ingest.check.ts` can
 * exercise the failure path that a live fetch of a healthy API never takes.
 */
export interface CodecovTotals {
  coverage?: number;
  files?: number;
  lines?: number;
  hits?: number;
  misses?: number;
  partials?: number;
}

/**
 * The coverage columns of the day's `ecosystem_daily_metrics` row. An unread
 * total names no column, so the upsert keeps what an earlier run stored.
 */
export function coverageColumns(totals: CodecovTotals | null) {
  if (totals === null) return {};
  return {
    test_coverage: totals.coverage ?? null,
    total_lines: totals.lines ?? null,
    covered_lines: totals.hits ?? null,
    missed_lines: totals.misses ?? null,
    partial_lines: totals.partials ?? null,
  };
}

/** The `degraded` entries for the reads that failed. An empty list is an answer. */
export function codecovGaps(
  components: readonly unknown[] | null,
  totals: CodecovTotals | null,
): string[] {
  const gaps: string[] = [];
  if (components === null) gaps.push("codecov components");
  if (totals === null) gaps.push("codecov repo totals");
  return gaps;
}
