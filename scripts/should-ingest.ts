/**
 * Decides whether this hourly tick runs the ingest.
 *
 * npm publishes a day's downloads the next day, usually 10:30–12:30 UTC but
 * not at a fixed hour, and GitHub starts crons 2–18 h late. No single cron
 * time lands right after npm, so the workflow ticks hourly and this gate
 * lets a tick through when npm has a day we have not stored.
 *
 * dev.to, GitHub and PostHog still need a daily reading when npm stalls (it
 * did for days in August and October), hence the evening floor.
 */
import { pathToFileURL } from "node:url";
import { latestCollectedDay, type NpmRangeDay } from "./npm-daily.js";

/** Our two busiest packages, one unscoped and one scoped: never a real zero day. */
const PROBES = ["eslint-plugin-node-security", "@interlace/eslint-devkit"];
/** From this UTC hour on, run even without a new npm day if today has no finished run. */
export const FLOOR_HOUR_UTC = 18;

export function shouldIngest(s: {
  now: Date;
  /** Newest day every probe has; null when npm could not be read. */
  npmDay: string | null;
  storedDay: string | null;
  /** started_at of the newest success/partial run. */
  lastFinishedAt: string | null;
}): { run: boolean; reason: string } {
  if (s.npmDay !== null && (s.storedDay === null || s.npmDay > s.storedDay)) {
    return { run: true, reason: `npm published ${s.npmDay}, we have ${s.storedDay}` };
  }
  const ranToday = s.lastFinishedAt?.slice(0, 10) === s.now.toISOString().slice(0, 10);
  if (!ranToday && s.now.getUTCHours() >= FLOOR_HOUR_UTC) {
    return { run: true, reason: `no finished run today by ${FLOOR_HOUR_UTC}:00 UTC` };
  }
  return { run: false, reason: `nothing new (npm ${s.npmDay}, stored ${s.storedDay})` };
}

async function newestNpmDay(now: Date): Promise<string | null> {
  const day = (back: number) =>
    new Date(now.getTime() - back * 86_400_000).toISOString().slice(0, 10);
  const days = await Promise.all(
    PROBES.map(async (name) => {
      try {
        const r = await fetch(
          `https://api.npmjs.org/downloads/range/${day(7)}:${day(1)}/${name}`,
          { signal: AbortSignal.timeout(20_000) },
        );
        if (!r.ok) throw new Error(String(r.status));
        const body = (await r.json()) as { downloads: NpmRangeDay[] };
        return latestCollectedDay([body.downloads]);
      } catch (e) {
        console.log(`::warning::npm probe ${name}: ${String(e)}`);
        return null;
      }
    }),
  );
  // The older of the two: a half-published day is not published.
  return days.includes(null) ? null : (days as string[]).sort()[0]!;
}

async function main(): Promise<void> {
  const { supabaseAdmin } = await import("./_supabase-admin.js");
  const now = new Date();
  const [npmDay, stored, finished] = await Promise.all([
    newestNpmDay(now),
    supabaseAdmin
      .from("plugin_daily_metrics")
      .select("observed_on")
      .not("npm_downloads_d1", "is", null)
      .order("observed_on", { ascending: false })
      .limit(1),
    supabaseAdmin
      .from("ingest_runs")
      .select("started_at")
      .eq("workflow", "daily-impact-ingest")
      .in("status", ["success", "partial"])
      .order("started_at", { ascending: false })
      .limit(1),
  ]);
  if (stored.error) throw new Error(`plugin_daily_metrics: ${stored.error.message}`);
  if (finished.error) throw new Error(`ingest_runs: ${finished.error.message}`);
  const { run, reason } = shouldIngest({
    now,
    npmDay,
    storedDay: stored.data[0]?.observed_on ?? null,
    lastFinishedAt: finished.data[0]?.started_at ?? null,
  });
  console.log(`[gate] run=${run}: ${reason}`);
  if (process.env.GITHUB_OUTPUT) {
    const { appendFileSync } = await import("node:fs");
    appendFileSync(process.env.GITHUB_OUTPUT, `run=${run}\n`);
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main().catch((e: unknown) => {
    console.error(e);
    process.exit(1);
  });
}
