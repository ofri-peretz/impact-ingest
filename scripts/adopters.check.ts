/**
 * npx tsx scripts/adopters.check.ts   (CI runs it as part of `npm run check`)
 *
 * Locks the adopter scan's verdicts. Code search matches text, so each case
 * pairs a real adopter (positive control) with the look-alike that must not
 * count. Pure functions only — no network, no database, no secrets.
 */
import assert from "node:assert/strict";

import { cycleStart, cycleTotal, packagesLeft, retryWaitMs } from "./adopter-cycle.js";
import {
  declaresDependency,
  isExternalActive,
  mentionsPackage,
  strongerVia,
} from "./adopter-match.js";

// package.json: a dependency KEY, not a substring.
{
  const dep = JSON.stringify({ devDependencies: { "eslint-plugin-jwt": "^1" } });
  assert.ok(declaresDependency(dep, "eslint-plugin-jwt"));
  const sibling = JSON.stringify({ devDependencies: { "eslint-plugin-jwt-security": "^1" } });
  assert.ok(!declaresDependency(sibling, "eslint-plugin-jwt"), "a sibling package is not ours");
  const ownName = JSON.stringify({ name: "eslint-plugin-node-security-rules" });
  assert.ok(!declaresDependency(ownName, "eslint-plugin-node-security"), "own name is not a dependency");
  assert.ok(!declaresDependency("{not json", "eslint-plugin-jwt"));
  console.log("✓ package.json: dependency key only");
}

// Config files: the package named as a whole word.
{
  assert.ok(mentionsPackage(`import jwt from "eslint-plugin-jwt";`, "eslint-plugin-jwt"));
  assert.ok(mentionsPackage(`require('eslint-plugin-jwt/recommended')`, "eslint-plugin-jwt"));
  assert.ok(!mentionsPackage(`import x from "eslint-plugin-jwt-security";`, "eslint-plugin-jwt"));
  assert.ok(!mentionsPackage(`import x from "@acme/eslint-plugin-jwt";`, "eslint-plugin-jwt"));
  assert.ok(mentionsPackage(`from "@interlace/eslint-devkit"`, "@interlace/eslint-devkit"));
  console.log("✓ config: whole package names only");
}

// Counted adopters: not a fork, not archived, not ours.
{
  const base = { full_name: "acme/app", fork: false, archived: false, owner: { login: "acme", type: "Organization" } };
  assert.ok(isExternalActive(base));
  assert.ok(!isExternalActive({ ...base, fork: true }));
  assert.ok(!isExternalActive({ ...base, archived: true }));
  assert.ok(!isExternalActive({ ...base, owner: { login: "Ofri-Peretz", type: "User" } }));
  assert.equal(strongerVia("package.json", "eslint.config"), "eslint.config");
  assert.equal(strongerVia("eslint.config", "package.json"), "eslint.config");
  console.log("✓ counts exclude forks, archived and self-owned repos");
}

// GitHub's own wait is honoured in full: 736 s was cut to 600 and retried
// inside the penalty (#27). Without one, wait for the reset, 60 to 90 s.
{
  assert.equal(retryWaitMs("736", null, 0), 736_000);
  assert.equal(retryWaitMs("30", null, 0), 30_000);
  assert.equal(retryWaitMs(null, null, 0), 60_000);
  assert.equal(retryWaitMs(null, "75", 0), 75_000);
  assert.equal(retryWaitMs(null, "3600", 0), 90_000);
  console.log("✓ rate limit: retry-after is waited out in full");
}

// One cycle is Sunday to Saturday (UTC). 2026-12-13 was a Sunday.
{
  assert.equal(cycleStart("2026-12-13"), "2026-12-13");
  assert.equal(cycleStart("2026-12-15"), "2026-12-13");
  assert.equal(cycleStart("2026-12-19"), "2026-12-13");
  assert.equal(cycleStart("2026-12-20"), "2026-12-20");
  assert.equal(cycleStart("2027-01-01"), "2026-12-27");

  const cycle = "2026-12-13";
  const a = { id: 1, name: "a" };
  const b = { id: 2, name: "b" };
  const lastWeek = { plugin_id: 2, observed_on: "2026-12-12" };
  // `a` had 0 adopters: its row alone says it was read.
  const aDone = { plugin_id: 1, observed_on: "2026-12-13" };
  const bDone = { plugin_id: 2, observed_on: "2026-12-14" };
  assert.deepEqual(packagesLeft([a, b], [lastWeek], cycle), [a, b], "a new cycle reads everything");
  assert.deepEqual(packagesLeft([a, b], [aDone, lastWeek], cycle), [b], "a rerun reads the rest");
  assert.deepEqual(packagesLeft([a, b], [aDone, bDone], cycle), []);

  const row = {
    plugin_name: "a",
    repo_full_name: "acme/app",
    is_fork: false,
    is_archived: false,
    last_seen: "2026-12-13",
  };
  const rows = [
    row,
    { ...row, plugin_name: "b", last_seen: "2026-12-14" }, // same repo, a later run
    { ...row, plugin_name: "b", repo_full_name: "acme/api", last_seen: "2026-12-14" },
    { ...row, repo_full_name: "acme/fork", is_fork: true },
    { ...row, repo_full_name: "acme/old", is_archived: true },
    { ...row, repo_full_name: "Ofri-Peretz/eslint" },
    { ...row, repo_full_name: "acme/gone", last_seen: "2026-12-12" }, // last cycle
    { ...row, repo_full_name: "acme/other", plugin_name: "untracked" },
  ];
  assert.equal(cycleTotal([a, b], [aDone, bDone], rows, cycle), 2);
  assert.equal(cycleTotal([a, b], [aDone, lastWeek], rows, cycle), null, "no total while one is unread");
  console.log("✓ adopters: a rerun continues the cycle");
}
