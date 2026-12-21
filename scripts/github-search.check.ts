import { readFileSync } from "node:fs";
/**
 * npx tsx scripts/github-search.check.ts   (CI runs it as `npm run check`)
 *
 * From 2026-10-08 the scheduled ingest wrote 0 for prs_merged_total and
 * external_prs_merged every day: a search that did not return the truth was
 * stored as a measured zero. The collector must answer null ("unknown") after
 * any error, and keep a real zero (positive control first).
 *
 * Drives the real fetchGitHubSearchCount with a stubbed fetch — no network.
 */
import assert from "node:assert/strict";

import { fetchGitHubSearchCount } from "./github-search.js";

const realFetch = globalThis.fetch;
const realToken = process.env.GITHUB_TOKEN;
const realError = console.error;
console.error = () => {};

async function countWith(
  status: number,
  body: unknown,
  token: string | undefined,
): Promise<number | null> {
  globalThis.fetch = (async () =>
    new Response(typeof body === "string" ? body : JSON.stringify(body), { status })) as typeof fetch;
  if (token === undefined) delete process.env.GITHUB_TOKEN;
  else process.env.GITHUB_TOKEN = token;
  return fetchGitHubSearchCount("is:pr is:merged author:x");
}

try {
  const ok = { total_count: 5000, incomplete_results: false };
  // Positive controls: a real count, and a real complete zero, are kept.
  assert.equal(await countWith(200, ok, "t"), 5000, "authenticated 200 → its count");
  assert.equal(
    await countWith(200, { total_count: 0, incomplete_results: false }, "t"),
    0,
    "a complete authenticated zero is a real zero",
  );

  // Every failure is unknown, never 0.
  const cases: [string, number, unknown, string | undefined][] = [
    ["401 bad credentials", 401, { message: "Bad credentials" }, "t"],
    ["403 rate limited", 403, { message: "API rate limit exceeded" }, "t"],
    ["422 validation failed", 422, { message: "Validation Failed" }, "t"],
    ["200 without total_count", 200, { message: "odd" }, "t"],
    ["200 with a non-JSON body", 200, "<html>", "t"],
    ["200 but incomplete_results", 200, { total_count: 0, incomplete_results: true }, "t"],
    ["no GITHUB_TOKEN", 200, { total_count: 0, incomplete_results: false }, undefined],
  ];
  for (const [name, status, body, token] of cases) {
    const got = await countWith(status, body, token);
    assert.equal(got, null, `${name}: expected unknown (null), got ${got}`);
  }
  // A clean 200 with total_count 0 is what GitHub returns when the Actions
  // token lacks pull-requests:read, so it cannot be caught at parse time.
  const wf = readFileSync(new URL("../.github/workflows/daily-impact-ingest.yml", import.meta.url), "utf8");
  assert.match(wf, /^\s+pull-requests:\s*read\b/m, "daily-impact-ingest.yml must grant pull-requests: read, or PR searches answer 0");
  console.log("✓ github search: failed, incomplete or unauthenticated → unknown, never 0");
} finally {
  globalThis.fetch = realFetch;
  console.error = realError;
  if (realToken === undefined) delete process.env.GITHUB_TOKEN;
  else process.env.GITHUB_TOKEN = realToken;
}
