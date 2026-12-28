// Weekly adopter scan: which public GitHub repos actually use our packages.
//
//   npm run adopters               # scan + write
//   npm run adopters -- --dry-run  # scan, print counts, write nothing
//
// Moved here from the agents repo's fetch-adopters.ts, whose launchd job
// (com.ofri.adopters) exited 127 every week because its wrapper binary was
// gone; plugin_adopters had been written exactly once, on 2026-05-31.
//
// For every tracked, non-deprecated package: GitHub code search over
// package.json / eslint.config / .eslintrc, then each matched file is read
// back and VERIFIED (a real dependency key, or the package named as a whole
// word), then repo facts come from /repos. Every verified repo is upserted
// with its fork/archived/owner flags; the COUNTS exclude forks, archived
// repos and ofri-peretz's own.
//
// Writes:
//   plugin_adopters      one row per (package, repo); first_seen is kept from
//                        the first scan that saw it, last_seen moves.
//   plugin_dependents    per package: unique external active repos. Until
//                        2026-10-19 this held code search's total_count,
//                        which counts FILES (secure-coding: 140 files, ~24
//                        repos), so the series steps down here on purpose.
//   metric_snapshots     github-adopters / unique_external_repos, dimension
//                        '' = unique repos across all packages, keyed to the
//                        Sunday that starts the cycle.
//
// A run continues the weekly cycle (adopter-cycle.ts): packages already read
// since Sunday are skipped, and the total is written once none are left. A
// dry run ignores the cycle and scans everything.
//
// Logs carry counts only (the repo is public; repo names stay in the table).
// A search that still fails in the second pass fails the run: a count missing
// a query is an undercount, so that package's plugin_dependents row and the
// total are not written, and the next run of the cycle reads it again.

import { supabaseAdmin } from "./_supabase-admin.js";
import {
  cycleStart,
  cycleTotal,
  packagesLeft,
  retryWaitMs,
  type AdopterRow,
  type DependentsRow,
} from "./adopter-cycle.js";
import {
  SELF_OWNERS,
  declaresDependency,
  isExternalActive,
  mentionsPackage,
  strongerVia,
  type DetectedVia,
  type RepoFacts,
} from "./adopter-match.js";
import { collectPaginated } from "./paginate.js";
import { trackedPackages } from "./plugin-catalog.js";

const dryRun = process.argv.includes("--dry-run");
const TOKEN = process.env.GITHUB_TOKEN;
if (!TOKEN) throw new Error("GITHUB_TOKEN is not set (code search needs auth)");

const TARGETS: ReadonlyArray<{ filename: string; via: DetectedVia }> = [
  { filename: "package.json", via: "package.json" },
  { filename: "eslint.config", via: "eslint.config" },
  { filename: ".eslintrc", via: "eslintrc" },
];

const sleep = (ms: number): Promise<void> =>
  new Promise((r) => setTimeout(r, ms));

async function gh(url: string): Promise<Response> {
  const headers = {
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    Authorization: `Bearer ${TOKEN}`,
  };
  let r = await fetch(url, { headers });
  // Rate limited: wait what GitHub asks and retry. One retry was not enough
  // for the Actions token: the first run (2026-10-18) lost 6 of ~140 searches
  // to a second 429.
  for (let a = 0; a < 4 && (r.status === 403 || r.status === 429); a += 1) {
    await sleep(
      retryWaitMs(
        r.headers.get("retry-after"),
        r.headers.get("x-ratelimit-reset"),
        Date.now(),
      ),
    );
    r = await fetch(url, { headers });
  }
  return r;
}

interface CodeItem {
  path: string;
  repository: { full_name: string };
}

/** Every matched (repo, path) for a query; null when GitHub would not answer. */
async function searchCode(q: string): Promise<CodeItem[] | null> {
  const items: CodeItem[] = [];
  // Code search returns at most 1,000 results (10 pages of 100).
  for (let page = 1; page <= 10; page += 1) {
    await sleep(7_000); // code search: 10 requests/minute
    const r = await gh(
      `https://api.github.com/search/code?q=${encodeURIComponent(q)}&per_page=100&page=${page}`,
    );
    if (!r.ok) {
      // Which limit it was decides the fix, and the old log could not tell.
      console.error(
        `[adopters] search → ${r.status} retry-after=${r.headers.get("retry-after") ?? "-"} remaining=${r.headers.get("x-ratelimit-remaining") ?? "-"}`,
      );
      return null;
    }
    const body = (await r.json()) as { items?: CodeItem[] };
    items.push(...(body.items ?? []));
    if ((body.items ?? []).length < 100) break;
  }
  return items;
}

/** The matched file at HEAD. raw.githubusercontent.com costs no API quota. */
async function readFile(fullName: string, path: string): Promise<string | null> {
  const r = await fetch(
    `https://raw.githubusercontent.com/${fullName}/HEAD/${path.split("/").map(encodeURIComponent).join("/")}`,
  );
  return r.ok ? r.text() : null;
}

interface RepoMeta extends RepoFacts {
  html_url: string;
  stargazers_count: number;
  forks_count: number;
  pushed_at: string | null;
}

const repoCache = new Map<string, RepoMeta | null>();
async function repoMeta(fullName: string): Promise<RepoMeta | null> {
  if (!repoCache.has(fullName)) {
    const r = await gh(`https://api.github.com/repos/${fullName}`);
    repoCache.set(fullName, r.ok ? ((await r.json()) as RepoMeta) : null);
  }
  return repoCache.get(fullName)!;
}

/** Every plugin_adopters row. Paged: one select stops at 1,000 rows. */
async function readAdopters(): Promise<Array<AdopterRow & { first_seen: string }>> {
  const rows = await collectPaginated(
    async (page) => {
      const { data, error } = await supabaseAdmin
        .from("plugin_adopters")
        .select("plugin_name,repo_full_name,is_fork,is_archived,first_seen,last_seen")
        .order("id")
        .range((page - 1) * 1000, page * 1000 - 1);
      if (error) throw new Error(`plugin_adopters: ${error.message}`);
      return data;
    },
    { perPage: 1000, maxPages: 1000 },
  );
  if (rows === null) throw new Error("plugin_adopters: more rows than the page budget");
  return rows;
}

async function main(): Promise<void> {
  const today = new Date().toISOString().slice(0, 10);
  const cycle = cycleStart(today);
  const { data: rows, error } = await supabaseAdmin
    .from("plugins")
    .select("id,name,slug,deprecated");
  if (error || !rows) throw new Error(`plugins: ${error?.message}`);
  const packages = trackedPackages(rows).filter((p) => !p.deprecated);

  const { data: cycleRows, error: cycleErr } = await supabaseAdmin
    .from("plugin_dependents")
    .select("plugin_id,observed_on")
    .gte("observed_on", cycle);
  if (cycleErr) throw new Error(`plugin_dependents: ${cycleErr.message}`);
  const dependents: DependentsRow[] = dryRun ? [] : cycleRows;

  const firstSeen = new Map(
    (await readAdopters()).map((k) => [`${k.plugin_name}|${k.repo_full_name}`, k.first_seen]),
  );

  const scanned: AdopterRow[] = []; // a dry run's total; it writes no rows to read back
  // Per package: the searches still to answer, and what the others found.
  let todo = packagesLeft(packages, dependents, cycle).map((p) => ({
    p,
    targets: TARGETS,
    found: new Map<string, DetectedVia>(),
  }));
  console.log(
    `[adopters] cycle ${cycle}: scanning ${todo.length} of ${packages.length} packages`,
  );

  // Packages whose search the token was throttled on get a second pass after
  // a cool-down: the Actions token is throttled in bursts, so the same query
  // usually answers a few minutes later (2026-10-18: 6, then 2, of ~140 lost).
  for (let pass = 1; pass <= 2 && todo.length > 0; pass += 1) {
    if (pass > 1) {
      console.log(`[adopters] second pass for ${todo.length} package(s) after a 3-min cool-down`);
      await sleep(180_000);
    }
    const again: typeof todo = [];
    for (const { p, targets, found } of todo) {
      const unanswered: typeof TARGETS[number][] = [];
      for (const t of targets) {
        const items = await searchCode(`"${p.name}" filename:${t.filename}`);
        if (items === null) {
          unanswered.push(t);
          continue;
        }
        for (const it of items) {
          const repo = it.repository.full_name;
          // Our own monorepos hold hundreds of matching files; never adopters.
          if (SELF_OWNERS.has(repo.split("/")[0]!.toLowerCase())) continue;
          if (found.get(repo) === t.via) continue; // already verified this way
          const text = await readFile(repo, it.path);
          if (text === null) continue;
          const real =
            t.via === "package.json"
              ? declaresDependency(text, p.name)
              : mentionsPackage(text, p.name);
          if (!real) continue;
          const prev = found.get(repo);
          found.set(repo, prev ? strongerVia(prev, t.via) : t.via);
        }
      }

      const complete = unanswered.length === 0;
      const upserts = [];
      let count = 0;
      for (const [repo, via] of found) {
        const m = await repoMeta(repo);
        if (!m) continue;
        upserts.push({
          plugin_name: p.name,
          repo_full_name: m.full_name,
          repo_url: m.html_url,
          stars: m.stargazers_count,
          forks: m.forks_count,
          is_fork: m.fork,
          is_archived: m.archived,
          last_pushed_at: m.pushed_at,
          detected_via: via,
          owner_type: m.owner.type,
          owner_login: m.owner.login,
          first_seen: firstSeen.get(`${p.name}|${m.full_name}`) ?? today,
          last_seen: today,
        });
        if (isExternalActive(m)) count += 1;
      }
      console.log(
        `[adopters] ${p.name}: ${found.size} verified, ${count} external active${complete ? "" : " (INCOMPLETE)"}`,
      );
      if (!complete) again.push({ p, targets: unanswered, found });
      if (dryRun) {
        scanned.push(...upserts);
        if (complete) dependents.push({ plugin_id: p.id, observed_on: today });
        continue;
      }

      if (upserts.length > 0) {
        const { error: upErr } = await supabaseAdmin
          .from("plugin_adopters")
          .upsert(upserts, { onConflict: "plugin_name,repo_full_name" });
        if (upErr) throw new Error(`plugin_adopters ${p.name}: ${upErr.message}`);
      }
      if (complete) {
        const { error: depErr } = await supabaseAdmin
          .from("plugin_dependents")
          .upsert(
            { plugin_id: p.id, observed_on: today, dependent_count: count },
            { onConflict: "plugin_id,observed_on" },
          );
        if (depErr) throw new Error(`plugin_dependents ${p.name}: ${depErr.message}`);
        dependents.push({ plugin_id: p.id, observed_on: today });
      }
    }
    todo = again;
  }

  const total = cycleTotal(packages, dependents, dryRun ? scanned : await readAdopters(), cycle);
  if (total === null) {
    throw new Error(
      `code search failed for ${todo.length} package(s): ${todo.map(({ p }) => p.name).join(", ")}; their counts and the ecosystem total were not written`,
    );
  }
  console.log(`[adopters] unique external active repos: ${total}`);
  if (dryRun) return;
  const { error: snapErr } = await supabaseAdmin.from("metric_snapshots").upsert(
    {
      source: "github-adopters",
      kind: "unique_external_repos",
      dimension: "",
      observed_on: cycle,
      value: total,
    },
    { onConflict: "source,kind,dimension,observed_on" },
  );
  if (snapErr) throw new Error(`metric_snapshots: ${snapErr.message}`);
}

main().catch((e: unknown) => {
  console.error(e);
  process.exit(1);
});
