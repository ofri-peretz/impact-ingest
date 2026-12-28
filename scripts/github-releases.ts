/**
 * Reads a GraphQL `releases.totalCount` answer as a count, or null for "unknown".
 *
 * GraphQL reports its errors with status 200, so the body has to be judged too.
 */
export function parseReleaseCount(status: number, body: unknown): number | null {
  if (status < 200 || status > 299) return null;
  const d = body as {
    errors?: unknown;
    data?: { repository?: { releases?: { totalCount?: unknown } } | null };
  } | null;
  if (d?.errors) return null;
  const count = d?.data?.repository?.releases?.totalCount;
  return typeof count === "number" ? count : null;
}

// Cumulative release count of a repo. One request: walking the REST pages hit
// its page budget at 2,000 releases and answered "unknown" from then on.
export async function fetchGitHubReleaseCount(
  owner: string,
  repo: string,
): Promise<number | null> {
  const token = process.env.GITHUB_TOKEN;
  let outcome: string;
  try {
    const r = await fetch("https://api.github.com/graphql", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify({
        query:
          "query($owner: String!, $repo: String!) { repository(owner: $owner, name: $repo) { releases { totalCount } } }",
        variables: { owner, repo },
      }),
    });
    const body: unknown = r.ok ? await r.json().catch(() => null) : null;
    const count = parseReleaseCount(r.status, body);
    if (count !== null) return count;
    const errors = (body as { errors?: unknown } | null)?.errors;
    outcome = `${r.status}${errors ? ` ${JSON.stringify(errors)}` : ""}`;
  } catch (err) {
    outcome = (err as Error).message;
  }
  console.error(
    `[github-releases] ${owner}/${repo} → ${outcome}${token ? "" : " (no GITHUB_TOKEN)"}: unknown`,
  );
  return null;
}
