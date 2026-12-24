/** npx tsx scripts/should-ingest.check.ts — when an hourly tick runs the ingest. Pure. */
import assert from "node:assert/strict";
import { shouldIngest } from "./should-ingest.js";

const at = (h: string) => new Date(`2026-12-24T${h}:00Z`);
const base = { npmDay: "2026-12-22", storedDay: "2026-12-22", lastFinishedAt: "2026-12-23T12:01:46+00:00" };

assert.equal(shouldIngest({ ...base, now: at("11:20"), npmDay: "2026-12-23" }).run, true, "npm has a new day");
assert.equal(shouldIngest({ ...base, now: at("06:14") }).run, false, "npm has not published yet");
assert.equal(shouldIngest({ ...base, now: at("12:20"), npmDay: null }).run, false, "an unread npm is not a new day");
assert.equal(shouldIngest({ ...base, now: at("18:00") }).run, true, "npm stalled: the evening floor still runs");
assert.equal(shouldIngest({ ...base, now: at("18:00"), npmDay: null }).run, true, "the floor does not need npm");
assert.equal(
  shouldIngest({ ...base, now: at("23:20"), storedDay: "2026-12-23", npmDay: "2026-12-23", lastFinishedAt: "2026-12-24T11:21:00+00:00" }).run,
  false,
  "already ran today",
);
assert.equal(shouldIngest({ ...base, now: at("11:20"), storedDay: null }).run, true, "empty table");
console.log("✓ shouldIngest: runs on a new npm day, once, with an evening floor");
