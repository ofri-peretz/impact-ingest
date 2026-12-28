/**
 * npx tsx scripts/daily-ingest.check.ts   (CI runs it as `npm run check`)
 *
 * Locks the npm per-day contract that replaced the carry-forward bug of
 * 2026-08-10..19: the ingest used to ask point/last-day — which answers with
 * the last day npm COLLECTED, not the last calendar day — and stamped that
 * number on the run date. When npm's stats pipeline stalled for a week, seven
 * consecutive observed_on dates got byte-identical values and the /loom
 * weekly rollup showed a 19,403-vs-45,927 crash that never happened.
 *
 * Contract under test, both directions (a quiet probe proves nothing without
 * a positive control):
 *   1. rows DO come out, keyed by npm's own day — positive control first;
 *   2. no row is ever emitted for a day npm did not report (the stall case —
 *      the old code fabricated exactly these rows);
 *   3. npm's zero-padding of not-yet-collected trailing days is dropped,
 *      while a real mid-series zero survives;
 *   4. d7/d30 are trailing sums ending at each row's own day;
 *   5. the tripwire counts identical trailing days, and a single changed
 *      value resets it.
 *
 * Pure functions only — no network, no database, no secrets.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { codecovGaps, coverageColumns } from "./codecov.js";
import { collectPaginated, parseRuleCounts } from "./paginate.js";
import {
  computeNpmDailyRows,
  latestCollectedDay,
  npmGapDays,
  trailingIdenticalDays,
  type NpmRangeDay,
} from "./npm-daily.js";
import {
  parseNpmRangeBody,
  planNpmRangeRequests,
  unreadTracked,
} from "./npm-range.js";

const DAY_MS = 86_400_000;
const isoDay = (t: number): string => new Date(t).toISOString().slice(0, 10);

/** `count` consecutive days ending at `end` (inclusive), fixed values. */
function series(
  end: string,
  count: number,
  value: (i: number) => number,
): NpmRangeDay[] {
  const endT = new Date(end).getTime();
  return Array.from({ length: count }, (_, i) => ({
    day: isoDay(endT - (count - 1 - i) * DAY_MS),
    downloads: value(i),
  }));
}

// ── 1. Positive control: rows come out keyed by npm's day ────────────────────
{
  const input = series("2026-08-25", 60, (i) => 100 + i);
  const rows = computeNpmDailyRows(input, 30);
  assert.equal(rows.length, 30, "backfillDays trims to the trailing 30");
  assert.equal(rows[rows.length - 1]!.day, "2026-08-25", "last row = last npm day");
  assert.equal(rows[rows.length - 1]!.d1, 159, "d1 is that day's own count");
  assert.equal(rows[0]!.day, "2026-07-27", "oldest kept day is 30 days back");
}

// ── 2. The stall: npm's last collected day is 5 days old ─────────────────────
// The old code would have stamped day-155's value onto 2026-08-25 (the run
// date). The contract: every emitted day exists in the input, and nothing
// newer than npm's last collected day is ever fabricated.
{
  const input = series("2026-08-20", 40, (i) => 100 + i);
  const rows = computeNpmDailyRows(input, 30);
  const inputDays = new Set(input.map((d) => d.day));
  for (const r of rows) {
    assert.ok(inputDays.has(r.day), `fabricated day ${r.day} not in npm data`);
  }
  assert.equal(
    rows[rows.length - 1]!.day,
    "2026-08-20",
    "nothing newer than npm's last collected day",
  );
}

// ── 3. Zero-padding dropped; real mid-series zero kept ───────────────────────
{
  const padded = [
    ...series("2026-08-23", 40, () => 10),
    { day: "2026-08-24", downloads: 0 },
    { day: "2026-08-25", downloads: 0 },
  ];
  const rows = computeNpmDailyRows(padded, 30);
  assert.equal(
    rows[rows.length - 1]!.day,
    "2026-08-23",
    "trailing zero-pad is not written",
  );

  const midZero = series("2026-08-25", 40, (i) => (i === 35 ? 0 : 10));
  const zeroDay = midZero[35]!.day;
  const rows2 = computeNpmDailyRows(midZero, 30);
  const hit = rows2.find((r) => r.day === zeroDay);
  assert.ok(hit, "a zero-download day followed by collected days survives");
  assert.equal(hit.d1, 0);
}

// ── 4. d7/d30 arithmetic ends at each row's own day ──────────────────────────
{
  const input = series("2026-08-25", 60, () => 10);
  const rows = computeNpmDailyRows(input, 30);
  const last = rows[rows.length - 1]!;
  assert.equal(last.d7, 70, "d7 = trailing 7 × 10");
  assert.equal(last.d30, 300, "d30 = trailing 30 × 10");
  const first = rows[0]!;
  assert.equal(first.d30, 300, "oldest kept day still has a full d30 window");

  // Days before the response's start count as 0 (young package).
  const young = series("2026-08-25", 3, () => 10);
  const youngRows = computeNpmDailyRows(young, 30);
  assert.equal(youngRows.length, 3);
  assert.equal(youngRows[2]!.d7, 30, "missing history counts 0, not garbage");
}

// ── 5. Tripwire: identical trailing days, and one change resets it ───────────
{
  assert.equal(trailingIdenticalDays([]), 0);
  assert.equal(trailingIdenticalDays(["a", "b", "c", "c", "c"]), 3);
  assert.equal(
    trailingIdenticalDays(["a", "b", "c", "c", "d"]),
    1,
    "one changed value resets the streak",
  );
  assert.equal(trailingIdenticalDays(["x", "x"]), 2);
}

console.log("daily-ingest.check ✓ npm per-day contract holds");

// ── 6. A partial page-walk is not a count ───────────────────────────────────
//
// The shape this replaces returned `total > 0 ? total : null`, so it failed
// safe ONLY when page one failed. A failure on page two or later produced a
// confident undercount that landed in a daily series, indistinguishable from
// a real dip — the more data there was, the more likely a hiccup lied.
//
// Positive control first: a walk that completes must still return the items,
// or every assertion below passes for the wrong reason.
{
  const pages = (...batches: number[][]) => {
    const calls: number[] = [];
    return {
      calls,
      fetchPage: async (page: number) => {
        calls.push(page);
        return batches[page - 1] ?? [];
      },
    };
  };

  // 1. Completes: two full pages then a short one.
  {
    const full = Array.from({ length: 3 }, (_, i) => i);
    const { fetchPage } = pages(full, full, [9]);
    const out = await collectPaginated(fetchPage, { perPage: 3, maxPages: 10 });
    assert.equal(out?.length, 7, "a completed walk returns every item");
  }

  // 2. A failed page yields null, NOT the pages already read.
  {
    const full = [1, 2, 3];
    const out = await collectPaginated(
      async (page) => (page === 2 ? null : full),
      { perPage: 3, maxPages: 10 },
    );
    assert.equal(out, null, "a failure mid-walk is unknown, not a partial sum");
  }

  // 3. Failing on page ONE is the case the old code got right; it must stay
  //    right, so the fix is not just moving the bug.
  {
    const out = await collectPaginated(async () => null, {
      perPage: 3,
      maxPages: 10,
    });
    assert.equal(out, null, "a failure on the first page is unknown");
  }

  // 4. Budget exhausted with a full final page: there is more we did not read,
  //    so the count is unknown. The old loop returned the truncated total.
  {
    const out = await collectPaginated(async () => [1, 2, 3], {
      perPage: 3,
      maxPages: 3,
    });
    assert.equal(out, null, "an exhausted page budget is unknown, not a total");
  }

  // 5. A genuine zero survives as zero. `total > 0 ? total : null` turned an
  //    empty first page into "unknown", which is the same class of error in
  //    the other direction — a real value reported as absent.
  {
    const out = await collectPaginated(async () => [], {
      perPage: 100,
      maxPages: 5,
    });
    assert.deepEqual(out, [], "an empty first page is a complete walk of zero");
  }

  // 6. It stops at the short page rather than paging forever.
  {
    const { calls, fetchPage } = pages([1, 2, 3], [4]);
    await collectPaginated(fetchPage, { perPage: 3, maxPages: 50 });
    assert.deepEqual(calls, [1, 2], "stops on the first short page");
  }

  console.log("✓ collectPaginated: a partial walk reports unknown, not a total");
}

// ── 7. A headline that disagrees with its own rows is not a source of truth ──
//
// `total_rules` was null for 175 days and `rule_count` for every plugin on
// every day, while the control room rendered both. Filling them from the
// published plugin-stats document is only an improvement if the document is
// checked — a number taken on faith while its own detail contradicts it is
// how a wrong figure survives review.
{
  const doc = (totalRules: number, plugins: unknown[]) => ({
    totalRules,
    plugins,
  });

  // Positive control first: a consistent document parses, and the map is
  // keyed the way the caller looks it up.
  {
    const out = parseRuleCounts(
      doc(46, [
        { name: "eslint-plugin-browser-security", rules: 40 },
        { name: "eslint-plugin-jwt", rules: 6 },
      ]),
    );
    assert.equal(out?.totalRules, 46);
    assert.equal(out?.byPlugin.get("eslint-plugin-browser-security"), 40);
    assert.equal(out?.byPlugin.size, 2);
  }

  // The guard that earns its place: the headline disagrees with the sum.
  {
    const out = parseRuleCounts(
      doc(999, [{ name: "eslint-plugin-jwt", rules: 6 }]),
    );
    assert.equal(out, null, "a self-contradicting document is unusable");
  }

  // A row that is not countable would silently shrink the sum, so a document
  // with any unusable row is rejected rather than partially believed — the
  // same rule as the page walk above.
  {
    const out = parseRuleCounts(
      doc(6, [{ name: "eslint-plugin-jwt", rules: 6 }, { name: 42 }]),
    );
    assert.equal(out, null, "an uncountable row invalidates the document");
  }

  // Shape failures.
  for (const bad of [null, {}, { totalRules: 5 }, { plugins: [] }, { totalRules: "5", plugins: [] }]) {
    assert.equal(parseRuleCounts(bad), null, `rejects ${JSON.stringify(bad)}`);
  }

  // An empty ecosystem is a legitimate zero, not a failure.
  assert.deepEqual(parseRuleCounts(doc(0, []))?.totalRules, 0);

  // An unpublished plugin is listed but not in the headline (2026-12: 673 vs 677).
  const unpublished = { name: "c", rules: 4, published: false };
  const mixed = parseRuleCounts(doc(5, [{ name: "a", rules: 5, published: true }, unpublished]));
  assert.equal(mixed?.totalRules, 5, "an unpublished plugin does not contradict the headline");
  assert.equal(mixed?.byPlugin.has("c"), false, "and is not reported");
  assert.equal(parseRuleCounts(doc(9, [{ name: "a", rules: 5 }, unpublished])), null, "a headline that does count it is still rejected");

  console.log("✓ parseRuleCounts: a headline must agree with its own rows");
}

// ── 8. One question, one writer: the cumulative total follows the accumulator ─
//
// These are STRUCTURAL assertions and they read source text, which is the
// right evidence for a claim about which file writes a column — but it is a
// claim about wiring, not behaviour, and the name says so.
//
// What they prevent: `ecosystem_daily_metrics.total_npm_downloads` used to be
// `previous row + today's delta`, seeded from zero on our first observation.
// It therefore omitted every download from before we started watching and
// every day we missed — 22,007 low by 2026-09-04, 4.6%, and plausible enough
// that nothing flagged it for months. `npm_alltime_downloads` measures the
// real thing. Two numbers answering one question is the defect; a second
// writer reappearing is how it comes back.
{
  const here = dirname(fileURLToPath(import.meta.url));
  const read = (f: string) => readFileSync(join(here, f), "utf-8");
  const ingest = read("daily-ingest.ts");
  const alltime = read("backfill-npm-alltime.ts");

  // Positive control: the accumulator's owner really does write the column.
  // Without this the assertion below passes just as well if NOBODY writes it.
  assert.match(
    alltime,
    /from\("ecosystem_daily_metrics"\)[\s\S]{0,200}total_npm_downloads/,
    "backfill-npm-alltime must write ecosystem_daily_metrics.total_npm_downloads",
  );

  // The ingest must not write it. Scoped to its ecosystem upsert rather than
  // the whole file, so the READ it still does for the ratio stays legal.
  const ecoUpsert = ingest.slice(
    ingest.indexOf('.from("ecosystem_daily_metrics")\n      .upsert('),
  ).slice(0, 900);
  assert.ok(ecoUpsert.length > 100, "found the ecosystem upsert to inspect");
  assert.ok(
    !ecoUpsert.includes("total_npm_downloads"),
    "daily-ingest must NOT write total_npm_downloads; the accumulator owns it",
  );

  // And the self-accumulating shape itself is gone, in any spelling.
  assert.ok(
    !/prevTotal|newTotal/.test(ingest),
    "the running-sum variables are gone, not merely unused",
  );

  console.log("✓ total_npm_downloads: written by the accumulator, and only there");
}

// ── 9. The ecosystem daily figure belongs to npm's day, not the run date ─────
//
// Structural, and named as wiring rather than behaviour. The behavioural half
// is already covered by case 1: `computeNpmDailyRows` keys rows by npm's own
// day. What this pins is that the ECOSYSTEM row stopped stamping that figure
// on the run date, which is the half that was missed when the same bug was
// fixed for plugin_daily_metrics in "2026-08-10..19".
//
// The residue of that miss is still in the table: 2026-08-11 through 08-16 all
// read 6,561 — six consecutive dates that never happened.
{
  const here = dirname(fileURLToPath(import.meta.url));
  const ingest = readFileSync(join(here, "daily-ingest.ts"), "utf-8");

  // Positive control: the figure IS written, keyed to npm's day. Without this
  // the assertion below passes just as well if nobody writes it at all.
  assert.match(
    ingest,
    /observed_on: latestNpmDay, daily_npm_downloads: dailySum/,
    "the daily figure must be written on npm's own day",
  );

  // The run-date row must not carry it. Scoped to that upsert so the npm-day
  // upsert below it stays legal.
  // Anchored on a field unique to the ecosystem run-date row. The first
  // version sliced from `observed_on: today,` — which appears in six upserts
  // in this file, the earliest being article snapshots — so it inspected the
  // wrong object and would have passed no matter what the ecosystem row
  // carried. Caught by planting the regression and watching nothing fail.
  const anchor = "total_packages: plugins?.length";
  assert.equal(
    ingest.split(anchor).length - 1,
    1,
    "the anchor must identify exactly one upsert",
  );
  const runDateUpsert = ingest.slice(ingest.indexOf(anchor)).slice(0, 500);
  assert.ok(
    !runDateUpsert.includes("daily_npm_downloads"),
    "the run-date row must NOT carry npm's daily figure",
  );

  console.log("✓ daily_npm_downloads: keyed to npm's day, not the run date");
}

// ── 10. Every status endRun can persist must satisfy the DB CHECK ────────────
//
// On 2026-09-04 commit 1b99c1b taught endRun a third terminal state and wrote
// it as "degraded". `ingest_runs_status_check` admits success/partial/error/
// running, so Postgres rejected the row — and because endRun discarded the
// PostgrestError, the whole terminal update vanished. The run logged
// "✓ 1469 rows written" while its audit row sat at 'running' forever, which is
// precisely the shape the monitor reads to decide a day was missed.
//
// Structural, because the failure lives in the gap between two files: no unit
// test of endRun can see a constraint that is declared in the database.
{
  const here = dirname(fileURLToPath(import.meta.url));
  const ingest = readFileSync(join(here, "daily-ingest.ts"), "utf-8");

  // Mirrors ingest_runs_status_check. Widening the constraint means widening
  // this line — deliberately, in a commit, rather than discovering it in prod.
  const ALLOWED = new Set(["success", "partial", "error", "running"]);

  const anchor = "async function endRun(";
  assert.equal(
    ingest.split(anchor).length - 1,
    1,
    "the anchor must identify exactly one endRun",
  );
  const body = ingest.slice(ingest.indexOf(anchor));
  const statusExpr = body.slice(
    body.indexOf("status:"),
    body.indexOf("error_message:"),
  );
  const emitted = [...statusExpr.matchAll(/"([a-z_]+)"/g)].map((m) => m[1]!);

  // Positive control: all three terminal states are really in that expression.
  // Without it, a refactor that stopped writing `status` at all would pass.
  assert.deepEqual(
    [...new Set(emitted)].sort(),
    ["error", "partial", "success"],
    "endRun must still emit all three terminal states",
  );

  for (const status of emitted)
    assert.ok(
      ALLOWED.has(status),
      `endRun writes status="${status}", which ingest_runs_status_check rejects`,
    );

  // The opening state is written by startRun and is under the same constraint.
  const open = ingest.slice(ingest.indexOf("async function startRun("));
  const opened = /status: "([a-z_]+)"/.exec(open)?.[1];
  assert.ok(
    opened && ALLOWED.has(opened),
    `startRun writes status="${opened}", which ingest_runs_status_check rejects`,
  );

  // A rejected close must be raised, never swallowed: the audit row is the
  // only evidence the run happened.
  // Anchored to line start so a commented-out throw does not satisfy it. The
  // first version matched `// if (error) throw ...` and passed on the very
  // regression it exists to catch.
  assert.match(
    body.slice(0, body.indexOf("\n}")),
    /^\s*if \(error\) throw new Error/m,
    "endRun must throw when the terminal update is rejected",
  );

  console.log("✓ ingest_runs status: every emitted value satisfies the CHECK");
}

// ── 11. Discovery must not be able to abort metric collection ────────────────
//
// syncPluginCatalog() is the first await in main(). It only decides which
// package *cards* exist — it collects no metric — yet for five consecutive
// nights (2026-09-08..12) it took the entire run down: `burgee` was published
// with category 'cli', plugins_category_check admitted only five categories,
// the insert was rejected, and the throw propagated out of main() before a
// single metric was read. Every one of those runs wrote rows_written: 0 and
// ecosystem_daily_metrics has no row at all for 2026-09-10..12.
//
// Case 6 of plugin-catalog.check.ts stops *that* category mismatch. This case
// stops the class: whatever the next discovery failure turns out to be — an
// npm outage, a new column, a fresh CHECK — it must degrade the run, not end
// it. The blast radius is the bug, not the trigger.
//
// Structural, because the failure is a missing try/catch: no unit test of
// syncPluginCatalog can observe what its *caller* does with a throw.
{
  const here = dirname(fileURLToPath(import.meta.url));
  const ingest = readFileSync(join(here, "daily-ingest.ts"), "utf-8");

  const anchor = "async function main(";
  assert.equal(
    ingest.split(anchor).length - 1,
    1,
    "the anchor must identify exactly one main",
  );
  const body = ingest.slice(ingest.indexOf(anchor));

  // Positive control: the call is really in main() and really being read.
  // Without it, a rename would make every assertion below vacuously true.
  assert.match(
    body,
    /await syncPluginCatalog\(\)/,
    "main must still call syncPluginCatalog",
  );

  // The call sits inside a try whose catch degrades rather than rethrows.
  // Anchored tightly: a bare `try {` anywhere earlier in main must not count.
  const opensCatch =
    /try \{\s*await syncPluginCatalog\(\);\s*\} catch \([a-z]+\) \{/.exec(body);
  assert.ok(
    opensCatch,
    "syncPluginCatalog() must be wrapped in its own try/catch — an unguarded " +
      "throw aborts main() before any metric is collected",
  );

  // Brace-match the catch body rather than lazy-matching to the first `}`.
  // The first version did the latter and stopped inside `${String(e)}`, so it
  // failed against the very fix it exists to hold — a template literal in the
  // catch was enough to defeat it.
  const from = opensCatch.index + opensCatch[0].length;
  let depth = 1;
  let i = from;
  for (; i < body.length && depth > 0; i++) {
    if (body[i] === "{") depth++;
    else if (body[i] === "}") depth--;
  }
  assert.equal(depth, 0, "the catch block must be brace-balanced");
  const caught = body.slice(from, i - 1);

  // Degrading means the audit row says so. A silent swallow is worse than the
  // throw: the run would report a clean success while the catalog went stale.
  assert.match(
    caught,
    /degraded\.push\(/,
    "the catch must degrade the run (degraded.push), not swallow the failure",
  );
  assert.doesNotMatch(
    caught,
    /\bthrow\b/,
    "the catch must not rethrow — that restores the total-outage behaviour",
  );

  console.log("✓ catalog discovery degrades the run, it cannot abort it");
}

// 6. The follower count is read before the dev.to warehouse runs. The
//    warehouse's join-date fill walks /users/:id until dev.to answers 429, and
//    a /followers/users call made after it lands inside that cool-down — 6 of
//    7 runs to 2026-09-27 went `partial` with "unknown this run: devto
//    followers" for exactly this reason.
{
  const here = dirname(fileURLToPath(import.meta.url));
  const ingest = readFileSync(join(here, "daily-ingest.ts"), "utf-8");
  const followers = ingest.indexOf("await fetchDevtoFollowers()");
  const warehouse = ingest.indexOf("await ingestDevtoWarehouse(");
  assert.ok(followers > 0 && warehouse > 0, "both calls must exist");
  assert.ok(
    followers < warehouse,
    "fetchDevtoFollowers must run before ingestDevtoWarehouse spends the dev.to rate limit",
  );
  console.log("✓ devto follower count is read before the warehouse spends the rate limit");
}

// ── npm range in bulk, and a lost package reaches the run status ─────────────
// One range call per package was 429'd after ~20 calls from 2026-10-06 on;
// the rest silently had no row (47 → 21 rows a day) while every run said
// "success". Unscoped names now share one bulk call; scoped names cannot.
{
  const names = [
    "eslint-plugin-pg",
    "@interlace/eslint-devkit",
    "burgee",
    "@interlace/eslint-formatter",
  ];
  const plan = planNpmRangeRequests(names);
  assert.deepEqual(plan, [
    ["eslint-plugin-pg", "burgee"],
    ["@interlace/eslint-devkit"],
    ["@interlace/eslint-formatter"],
  ]);
  assert.equal(
    planNpmRangeRequests(Array.from({ length: 130 }, (_, i) => `p${i}`)).length,
    2,
    "npm takes at most 128 names per bulk call",
  );
  assert.deepEqual(plan.flat().sort(), [...names].sort(), "every name requested once");

  const day = { day: "2026-10-16", downloads: 7 };
  const bulk = parseNpmRangeBody(
    { "eslint-plugin-pg": { downloads: [day] }, burgee: null },
    ["eslint-plugin-pg", "burgee"],
  );
  assert.deepEqual(bulk.get("eslint-plugin-pg"), [day]);
  assert.deepEqual(bulk.get("burgee"), [], "npm's null = no downloads, not a failure");
  const single = parseNpmRangeBody({ package: "burgee", downloads: [day] }, ["burgee"]);
  assert.deepEqual(single.get("burgee"), [day], "a one-name call has the single shape");

  const here = dirname(fileURLToPath(import.meta.url));
  const ingest = readFileSync(join(here, "daily-ingest.ts"), "utf-8");
  assert.match(
    ingest,
    /if \(npm\.failed\.length > 0\) \{[\s\S]{0,300}degraded\.push\(/,
    "a package npm did not answer for must make the run partial",
  );
  console.log("✓ npm range: bulk plan, both response shapes, unread packages degrade the run");
}

// ── A daily total missing a package is not written ───────────────────────────
// The total is written once, on npm's newest day. Summed without an unread
// package it was too low, looked like any other day, and was never corrected.
{
  const tracked = ["eslint-plugin-pg", "burgee"];
  assert.deepEqual(
    unreadTracked(tracked, ["burgee", "eslint"]),
    ["burgee"],
    "an unread tracked package blocks the total, and is named",
  );
  assert.deepEqual(
    unreadTracked(tracked, ["eslint"]),
    [],
    "the reference package is not in the total, so losing it blocks nothing",
  );
  assert.deepEqual(unreadTracked(tracked, []), [], "everything read: written");

  // Wiring: the ingest consults it, and the write sits behind the answer.
  const here = dirname(fileURLToPath(import.meta.url));
  const ingest = readFileSync(join(here, "daily-ingest.ts"), "utf-8");
  assert.match(
    ingest,
    /const unread = unreadTracked\([^;]*npm\.failed,?\s*\);/,
    "the ingest must ask which tracked packages npm left unread",
  );
  assert.match(
    ingest,
    /if \(unread\.length > 0\) \{[\s\S]{0,250}\} else if \(latestNpmDay !== null\) \{[\s\S]{0,200}daily_npm_downloads: dailySum/,
    "the daily total must be written only when no tracked package is unread",
  );
  console.log("✓ daily total: skipped when a package is unread");
}

// ── A quiet package keeps its real zero days ─────────────────────────────────
// npm collects a day for every package at once. Judged per package, a package
// with no downloads on the last few days lost those rows ("maybe not
// collected"), leaving 43–47 rows a day where 48 packages exist.
{
  const busy = series("2026-10-17", 40, () => 50);
  const quiet = series("2026-10-17", 40, (i) => (i >= 38 ? 0 : 3));
  const tomorrow = [...busy, { day: "2026-10-18", downloads: 0 }];
  const through = latestCollectedDay([tomorrow, quiet]);
  assert.equal(through, "2026-10-17", "last day ANY package has downloads on");
  const rows = computeNpmDailyRows(quiet, 30, through);
  assert.equal(rows.length, 30, "quiet package still gets every collected day");
  assert.equal(rows[rows.length - 1]!.day, "2026-10-17");
  assert.equal(rows[rows.length - 1]!.d1, 0, "its zero is recorded, not dropped");
  assert.equal(
    computeNpmDailyRows(tomorrow, 30, through).at(-1)!.day,
    "2026-10-17",
    "npm's zero-padded not-yet-collected day is still dropped",
  );
  assert.equal(computeNpmDailyRows(quiet, 30, null).length, 0, "nothing collected → no rows");
  console.log("✓ npm collected-day is judged across packages; quiet packages keep zero days");
}

// ── npm's empty days are missing data, not zero ──────────────────────────────
// npm's range API answered 0 for EVERY package on 2026-10-13..15 (and 10-06,
// 10-19..21, 09-03/07/08/15), `eslint` at ~30M/day included. The ingest stored
// those as real zeros, so d7 read 42k and the North Star looked like a
// collapse. A gap is a day where all our packages AND the reference read 0;
// it is stored as d1 NULL, d7/d30 stay raw sums over the days with data, and
// the number of missing days rides alongside so a reader can tell.
{
  const gapDays = new Set(["2026-10-06", "2026-10-13", "2026-10-14", "2026-10-15"]);
  const ours = Array.from({ length: 48 }, (_, k) =>
    series("2026-10-25", 46, (i) => {
      const day = isoDay(new Date("2026-10-25").getTime() - (45 - i) * DAY_MS);
      if (gapDays.has(day)) return 0;
      if (k === 0 && day === "2026-10-08") return 0; // one package's real quiet day
      if (day === "2026-10-01") return 0; // all ours quiet, eslint not: not a gap
      return 10 + k;
    }),
  );
  const eslint = [
    ...series("2026-10-25", 46, (i) => {
      const day = isoDay(new Date("2026-10-25").getTime() - (45 - i) * DAY_MS);
      return gapDays.has(day) ? 0 : 30_000_000;
    }),
    { day: "2026-10-26", downloads: 0 }, // not collected yet: tail, not a gap
  ];
  const through = latestCollectedDay(ours);
  const gaps = npmGapDays(ours, eslint, through);
  const rows = computeNpmDailyRows(ours[5]!, 30, through, gaps);
  const at = (d: string) => rows.find((r) => r.day === d)!;

  for (const d of ["2026-10-13", "2026-10-14", "2026-10-15"]) {
    assert.equal(at(d).d1, null, `${d} is a gap: d1 must be NULL, not 0`);
  }
  // 10-16's window is 10-10..10-16: 10-13/14/15 missing, four days at 15 each.
  assert.equal(at("2026-10-16").d7, 60, "d7 = raw sum over the 4 days with data");
  assert.equal(at("2026-10-16").missing_d7, 3, "three of the seven days missing");
  // 10-25's d30 window (09-26..10-25) holds 10-06, 10-13..15 → 4 missing.
  assert.equal(at("2026-10-25").missing_d30, 4);
  assert.equal(at("2026-10-25").d30, (30 - 4 - 1) * 15, "d30 sums days with data (10-01 a real 0)");
  assert.equal(at("2026-10-01").d1, 0, "all ours 0 but eslint not: a real zero, not a gap");
  assert.equal(at("2026-10-01").missing_d7, 0);

  assert.deepEqual(
    [...gaps].filter((d) => d >= "2026-10-01").sort(),
    [...gapDays].sort(),
    "gaps = days all packages AND eslint read 0, before the collected tail",
  );
  assert.ok(
    computeNpmDailyRows(ours[0]!, 30, through, gaps).find((r) => r.day === "2026-10-08")!.d1 === 0,
    "one package's lone 0 is that package's real zero",
  );
  assert.ok(!gaps.has("2026-10-26"), "npm's not-yet-collected tail is not a gap");

  // A window with no data at all has no sum to report.
  const allGap = new Set(Array.from({ length: 7 }, (_, i) => `2026-10-1${i}`));
  const flat = series("2026-10-20", 40, (i) => (i >= 30 && i <= 36 ? 0 : 5));
  const r16 = computeNpmDailyRows(flat, 30, "2026-10-20", allGap).find((r) => r.day === "2026-10-16")!;
  assert.equal(r16.d7, null, "seven missing days → d7 NULL, not 0");
  assert.equal(r16.missing_d7, 7);
  console.log("✓ npm gap days are NULL, d7/d30 sum days with data and count the missing");
}

// ── A failed Codecov read is a gap, not five empty values ────────────────────
// The day's row was upserted with `repoTotals?.x ?? null`, so a failed read
// erased what an earlier run that day had stored, and the run still said
// `success`.
{
  assert.deepEqual(
    coverageColumns({ coverage: 91.5, files: 9, lines: 200, hits: 183, misses: 17, partials: 0 }),
    {
      test_coverage: 91.5,
      total_lines: 200,
      covered_lines: 183,
      missed_lines: 17,
      partial_lines: 0,
    },
    "a completed read writes all five, a real 0 included",
  );
  // deepEqual, not a null check: a present key holding null or undefined is
  // still a column in the upsert.
  assert.deepEqual(coverageColumns(null), {}, "an unread total names no column");

  assert.deepEqual(codecovGaps([], {}), [], "no component is an answer, not a gap");
  assert.deepEqual(codecovGaps(null, {}), ["codecov components"]);
  assert.deepEqual(codecovGaps([], null), ["codecov repo totals"]);
  assert.equal(codecovGaps(null, null).length, 2, "each failed read is named");

  // Wiring: the run must use both, and a thrown read must reach them as null.
  const here = dirname(fileURLToPath(import.meta.url));
  const ingest = readFileSync(join(here, "daily-ingest.ts"), "utf-8");
  assert.match(ingest, /^\s*\.\.\.coverageColumns\(repoTotals\),$/m);
  assert.match(ingest, /^\s*degraded\.push\(\.\.\.codecovGaps\(components, repoTotals\)\);$/m);
  assert.match(ingest, /withRetry\(fetchCodecovComponents,/);
  assert.match(ingest, /withRetry\(fetchCodecovRepoTotals,/);
  assert.doesNotMatch(
    ingest,
    /^\s*(test_coverage|total_lines|covered_lines|missed_lines|partial_lines): repoTotals/m,
    "no coverage column may be written around coverageColumns",
  );

  console.log("✓ codecov: a failed read is a gap");
}
