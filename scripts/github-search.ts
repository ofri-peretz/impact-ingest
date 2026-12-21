/**
 * Reads a GitHub /search/issues response as a count, or null for "unknown".
 *
 * From 2026-10-08 every scheduled run wrote 0 for prs_merged_total and
 * external_prs_merged (real values 1836 / 13): the search answered, but not
 * with the truth, and `total_count ?? 0` stored that as a measurement. A 0 is
 * only kept when the search ran authenticated, succeeded, and says its result
 * is complete; anything else is null, which the caller records as degraded.
 */
export function parseSearchCount(
  status: number,
  body: unknown,
  authenticated: boolean,
): number | null {
  if (!authenticated) return null;
  if (status < 200 || status > 299) return null;
  const d = body as { total_count?: unknown; incomplete_results?: unknown } | null;
  if (d?.incomplete_results === true) return null;
  return typeof d?.total_count === "number" ? d.total_count : null;
}

// GitHub Search count for a query (e.g. PRs authored by Ofri on others' repos).
export async function fetchGitHubSearchCount(q: string): Promise<number | null> {
  const token = process.env.GITHUB_TOKEN;
  const r = await fetch(
    `https://api.github.com/search/issues?q=${encodeURIComponent(q)}&per_page=1`,
    {
      headers: {
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
    },
  );
  const body: unknown = r.ok ? await r.json().catch(() => null) : null;
  const count = parseSearchCount(r.status, body, Boolean(token));
  if (count === null)
    console.error(`[github-search] "${q}" → ${r.status}${token ? "" : " (no GITHUB_TOKEN)"}: unknown`);
  return count;
}
