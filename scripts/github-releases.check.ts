/**
 * npx tsx scripts/github-releases.check.ts   (CI runs it as `npm run check`)
 *
 * The count walked at most 20 pages of 100, so once the repo passed 2,000
 * releases every run read "unknown", and nothing recorded the missing row.
 *
 * Drives the real fetchGitHubReleaseCount with a stubbed fetch — no network.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { fetchGitHubReleaseCount, parseReleaseCount } from "./github-releases.js";

const body = (totalCount: unknown) => ({ data: { repository: { releases: { totalCount } } } });

assert.equal(parseReleaseCount(200, body(2026)), 2026, "a count above 2,000 is read");
assert.equal(parseReleaseCount(200, body(0)), 0, "a real zero is a zero");

const unknown: [string, number, unknown][] = [
  ["GraphQL error body", 200, { data: { repository: null }, errors: [{ message: "Could not resolve" }] }],
  ["errors beside a count", 200, { ...body(0), errors: [{ message: "timeout" }] }],
  ["non-200 status", 502, body(7)],
  ["no count", 200, {}],
  ["no body", 200, null],
  ["a count that is not a number", 200, body("2026")],
];
for (const [name, status, b] of unknown)
  assert.equal(parseReleaseCount(status, b), null, `${name}: expected unknown (null)`);

const realFetch = globalThis.fetch;
const realToken = process.env.GITHUB_TOKEN;
const realError = console.error;
const logged: string[] = [];
let calls = 0;
let sent = "";
console.error = (line: string) => void logged.push(line);

async function countWith(answer: () => Response): Promise<number | null> {
  calls = 0;
  logged.length = 0;
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    calls++;
    sent = `${init?.method} ${url} ${init?.body}`;
    return answer();
  }) as typeof fetch;
  return fetchGitHubReleaseCount("o", "r");
}

try {
  process.env.GITHUB_TOKEN = "t";
  assert.equal(await countWith(() => Response.json(body(2026))), 2026);
  assert.equal(calls, 1, "one request, however many releases");
  assert.match(sent, /^POST https:\/\/api\.github\.com\/graphql .*releases \{ totalCount \}/);
  assert.match(sent, /"variables":\{"owner":"o","repo":"r"\}/, "it asks about the given repo");
  assert.equal(logged.length, 0, "a good read logs no error");

  const failures: [string, () => Response][] = [
    ["non-200", () => new Response("no", { status: 401 })],
    ["non-JSON body", () => new Response("<html>")],
    ["GraphQL error", () => Response.json({ errors: [{ message: "x" }] })],
    ["network error", () => { throw new TypeError("fetch failed"); }],
  ];
  for (const [name, answer] of failures) {
    assert.equal(await countWith(answer), null, `${name}: expected unknown (null)`);
    assert.equal(logged.length, 1, `${name}: must be logged`);
  }
} finally {
  globalThis.fetch = realFetch;
  console.error = realError;
  if (realToken === undefined) delete process.env.GITHUB_TOKEN;
  else process.env.GITHUB_TOKEN = realToken;
}

// Wiring: an unknown count reaches the run as null, and degrades it.
const ingest = readFileSync(new URL("./daily-ingest.ts", import.meta.url), "utf8");
assert.match(
  ingest,
  /const releases = await fetchGitHubReleaseCount\([^;?|]*\);/,
  "no fallback value may replace an unknown count",
);
assert.match(
  ingest,
  /if \(releases !== null\) \{[\s\S]{0,450}\} else degraded\.push\("github releases"\);/,
  "a null release count must add `github releases` to degraded",
);

console.log("✓ releases: the count has no page ceiling, and a failed read is unknown");
