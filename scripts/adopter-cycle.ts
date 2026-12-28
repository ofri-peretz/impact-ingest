// What is left of this week's adopter scan (adopters.ts). Pure: no fetch, no
// Supabase, so adopters.check.ts runs without secrets.
//
// A scan can outlive the Actions job limit, so its unit is the weekly cycle
// and not the run: each package's plugin_dependents row marks it as read, a
// rerun reads the rest, and the total waits until every package has a row.

import { isExternalActive } from "./adopter-match.js";

/** The Sunday (UTC) that starts the cycle `day` (YYYY-MM-DD) belongs to. */
export function cycleStart(day: string): string {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - d.getUTCDay());
  return d.toISOString().slice(0, 10);
}

export interface DependentsRow {
  plugin_id: number;
  observed_on: string;
}

/** Packages with no plugin_dependents row in this cycle. 0 adopters is a row. */
export function packagesLeft<P extends { id: number }>(
  packages: readonly P[],
  dependents: readonly DependentsRow[],
  cycle: string,
): P[] {
  const done = new Set(
    dependents.filter((d) => d.observed_on >= cycle).map((d) => d.plugin_id),
  );
  return packages.filter((p) => !done.has(p.id));
}

export interface AdopterRow {
  plugin_name: string;
  repo_full_name: string;
  is_fork: boolean | null;
  is_archived: boolean | null;
  last_seen: string;
}

/**
 * Unique external active repos seen in this cycle, by any of its runs; null
 * while a package is still unread, because that count would be an undercount.
 */
export function cycleTotal(
  packages: ReadonlyArray<{ id: number; name: string }>,
  dependents: readonly DependentsRow[],
  adopters: readonly AdopterRow[],
  cycle: string,
): number | null {
  if (packagesLeft(packages, dependents, cycle).length > 0) return null;
  const names = new Set(packages.map((p) => p.name));
  const repos = adopters.filter(
    (a) =>
      a.last_seen >= cycle &&
      names.has(a.plugin_name) &&
      isExternalActive({
        full_name: a.repo_full_name,
        fork: a.is_fork ?? false,
        archived: a.is_archived ?? false,
        owner: { login: a.repo_full_name.split("/")[0]!, type: "" },
      }),
  );
  return new Set(repos.map((a) => a.repo_full_name)).size;
}

/**
 * How long to wait after a 403/429. GitHub's retry-after is waited out in
 * full: it asks for up to 736 s, and a retry inside the penalty fails too.
 * Without one, wait for the rate-limit reset, between 60 and 90 s.
 */
export function retryWaitMs(
  retryAfter: string | null,
  rateLimitReset: string | null,
  now: number,
): number {
  const after = Number(retryAfter) * 1000;
  if (after > 0) return Math.max(after, 1_000);
  const reset = Number(rateLimitReset) * 1000 - now;
  return Math.min(90_000, Math.max(reset || 0, 60_000));
}
