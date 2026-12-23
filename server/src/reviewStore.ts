import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { OAuth2Client } from "google-auth-library";
import type { DiscoveredLocation, InternalLocationId } from "./googleBusinessProfile.js";
import { listLocations } from "./googleBusinessProfile.js";
import {
  fetchLocationReviews,
  reviewExists,
  type AllBusinessReviews,
  type BusinessReview,
} from "./googleBusinessReviews.js";
import { getAuthorizedClient } from "./googleAuth.js";
import { diffAndRecordReviews, missingReviewIds } from "./reviewHistoryStore.js";
import { clearAlert, raiseAlert } from "./alerts.js";

// Every review of every location, kept by the server itself (in memory and
// on the persistent volume) instead of fetched from Google on every page
// load — that, with 15,000+ reviews on 0.2 vCPU / 512 MB, left the server
// with no CPU or memory to spare.
//
// - Opening the dashboard just gets this list.
// - Every 10 minutes (and on "Vernieuwen"), only the newest-updated
//   reviews are fetched — new reviews, edits, new replies — and merged in.
// - Twice a night (03:00 and 05:00 Dutch time) every location is fetched
//   in full, for spotting removed reviews (which needs two full fetches).
// - A reply posted from the dashboard is written into the list at once.

const __dirname = dirname(fileURLToPath(import.meta.url));
const DATA_DIR = join(__dirname, "..", ".data");
const STORE_FILE = join(DATA_DIR, "reviews-cache.json");

const INCREMENTAL_EVERY_MS = 10 * 60_000;
/** Overlap when fetching "since the newest we have": a review edited just
 * before the last fetch can show up again; that's harmless. */
const OVERLAP_MS = 60 * 60_000;
const FULL_HOURS = [3, 5];
const SAVE_DELAY_MS = 20_000;
const MAX_MISSING_CHECKS_PER_LOCATION = 25;

interface StoreFile {
  data: AllBusinessReviews;
  lastFullAt: string | null;
  lastIncrementalAt: string | null;
}

let state: StoreFile = { data: { reviews: {}, complete: {} }, lastFullAt: null, lastIncrementalAt: null };
let loaded = false;
let saveTimer: NodeJS.Timeout | null = null;
let running: Promise<void> | null = null;
const fullDoneFor = new Set<string>();

function load(): void {
  if (loaded) return;
  loaded = true;
  if (!existsSync(STORE_FILE)) return;
  try {
    state = JSON.parse(readFileSync(STORE_FILE, "utf-8")) as StoreFile;
  } catch (err) {
    console.error("review store: unreadable, starting empty:", (err as Error).message);
  }
}

function scheduleSave(): void {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    try {
      if (!existsSync(DATA_DIR)) mkdirSync(DATA_DIR, { recursive: true });
      writeFileSync(STORE_FILE, JSON.stringify(state), "utf-8");
    } catch (err) {
      console.error("review store: save failed:", (err as Error).message);
    }
  }, SAVE_DELAY_MS);
}

function byNewestUpdate(a: BusinessReview, b: BusinessReview): number {
  return (b.updateTime ?? b.createTime ?? "").localeCompare(a.updateTime ?? a.createTime ?? "");
}

function hasData(): boolean {
  return Object.keys(state.data.reviews).length > 0;
}

/** Runs one refresh at a time; a second caller waits for the running one. */
function exclusive(task: () => Promise<void>): Promise<void> {
  running ??= task().finally(() => {
    running = null;
  });
  return running;
}

// ---- Full fetch (with removal detection) ----

async function checkMissingReviews(
  auth: OAuth2Client,
  loc: DiscoveredLocation,
  location: InternalLocationId,
  list: BusinessReview[],
): Promise<Set<string>> {
  const gone = new Set<string>();
  // A different random handful each run, so a long list still gets through.
  const missing = missingReviewIds(location, list)
    .map((id) => ({ id, order: Math.random() }))
    .sort((a, b) => a.order - b.order)
    .slice(0, MAX_MISSING_CHECKS_PER_LOCATION)
    .map((m) => m.id);
  for (const reviewId of missing) {
    if ((await reviewExists(auth, loc.accountName, loc.googleLocationId, reviewId)) === false) gone.add(reviewId);
  }
  if (missing.length > 0) {
    console.log(`review store: ${location} incomplete — checked ${missing.length} missing review(s), ${gone.size} not found at Google`);
  }
  return gone;
}

/** Every location in full, one at a time (keeps the memory peak to one
 * location's list), compared with the stored history for removals. */
async function fullRefresh(): Promise<void> {
  const auth = getAuthorizedClient();
  const locations = (await listLocations(auth)).filter((l) => l.internalId);
  const failed: string[] = [];
  for (const loc of locations) {
    const id = loc.internalId as InternalLocationId;
    try {
      const { reviews, complete } = await fetchLocationReviews(auth, loc);
      const confirmedGone = complete ? new Set<string>() : await checkMissingReviews(auth, loc, id, reviews);
      diffAndRecordReviews(id, reviews, complete, confirmedGone);
      state.data.reviews[id] = reviews;
      state.data.complete[id] = complete;
      if (!complete) console.warn(`review store: ${id} full fetch incomplete (${reviews.length})`);
    } catch (err) {
      console.error(`review store: full fetch failed for ${id}:`, (err as Error).message);
      failed.push(`${id}: ${(err as Error).message}`);
    }
  }
  reportFetchProblems(failed);
  state.lastFullAt = new Date().toISOString();
  state.lastIncrementalAt = state.lastFullAt;
  scheduleSave();
  logMemory("full refresh");
}

// ---- Incremental fetch ----

/** Only what changed since the newest review we have, per location; a
 * location we have nothing for yet is fetched in full. */
async function incrementalRefresh(): Promise<void> {
  const auth = getAuthorizedClient();
  const locations = (await listLocations(auth)).filter((l) => l.internalId);
  let changedTotal = 0;
  const failed: string[] = [];
  for (const loc of locations) {
    const id = loc.internalId as InternalLocationId;
    const current = state.data.reviews[id];
    try {
      if (!current) {
        const { reviews, complete } = await fetchLocationReviews(auth, loc);
        diffAndRecordReviews(id, reviews, complete);
        state.data.reviews[id] = reviews;
        state.data.complete[id] = complete;
        changedTotal += reviews.length;
        continue;
      }
      const newest = current.reduce((max, r) => {
        const t = r.updateTime ?? r.createTime ?? "";
        return t > max ? t : max;
      }, "");
      const since = newest ? new Date(Date.parse(newest) - OVERLAP_MS).toISOString() : undefined;
      const { reviews: fresh } = await fetchLocationReviews(auth, loc, since);
      const byId = new Map(current.map((r) => [r.id, r]));
      let changed = 0;
      for (const r of fresh) {
        const old = byId.get(r.id);
        if (
          !old ||
          old.updateTime !== r.updateTime ||
          old.responded !== r.responded ||
          old.replyText !== r.replyText ||
          old.responseTime !== r.responseTime
        ) {
          byId.set(r.id, r);
          changed++;
        }
      }
      if (changed > 0) {
        const merged = [...byId.values()].sort(byNewestUpdate);
        // Edits are spotted here; removals only by the full fetch.
        diffAndRecordReviews(id, merged, false);
        state.data.reviews[id] = merged;
        changedTotal += changed;
      }
    } catch (err) {
      console.error(`review store: update failed for ${id}:`, (err as Error).message);
      failed.push(`${id}: ${(err as Error).message}`);
    }
  }
  reportFetchProblems(failed);
  state.lastIncrementalAt = new Date().toISOString();
  if (changedTotal > 0) {
    scheduleSave();
    console.log(`review store: ${changedTotal} new or changed review(s)`);
  }
}

/** A mail when reviews can't be fetched (see ./alerts), cleared once a
 * round works again. */
function reportFetchProblems(failed: string[]): void {
  if (failed.length === 0) {
    clearAlert("reviews");
    return;
  }
  raiseAlert(
    "reviews",
    "Reviews kunnen niet (allemaal) worden opgehaald bij Google",
    "Het ophalen van reviews via Google Business Profile mislukt. Het dashboard toont de laatst opgehaalde reviews; nieuwe reviews komen er pas bij als dit is opgelost.\n\n" +
      failed.map((f) => f.replace(/\s+/g, " ").slice(0, 300)).join("\n"),
  );
}

// ---- Public ----

/** The stored list; on a first start without anything stored, waits for
 * the first full fetch. */
export async function getStoredReviews(): Promise<AllBusinessReviews> {
  load();
  if (!hasData()) await exclusive(fullRefresh);
  return state.data;
}

/** Fetches what's new now ("Vernieuwen", and just before a report) unless
 * that happened less than `maxAgeMs` ago. */
export async function refreshStoredReviews(maxAgeMs = 0): Promise<AllBusinessReviews> {
  load();
  const age = state.lastIncrementalAt ? Date.now() - Date.parse(state.lastIncrementalAt) : Infinity;
  if (!hasData()) await exclusive(fullRefresh);
  else if (age > maxAgeMs) await exclusive(incrementalRefresh);
  return state.data;
}

/** Reviews created or updated in the last `days` days, per location (the
 * dashboard's recent window). */
export async function recentStoredReviews(days = 14): Promise<Partial<Record<InternalLocationId, BusinessReview[]>>> {
  const all = await getStoredReviews();
  const cutoff = new Date(Date.now() - days * 86_400_000).toISOString();
  const out: Partial<Record<InternalLocationId, BusinessReview[]>> = {};
  for (const [id, list] of Object.entries(all.reviews)) {
    out[id as InternalLocationId] = (list ?? []).filter(
      (r) => (r.createTime ?? "") >= cutoff || (r.updateTime ?? "") >= cutoff,
    );
  }
  return out;
}

/** A reply posted from the dashboard, written into the list at once. */
export function applyReply(location: InternalLocationId, reviewId: string, comment: string, updateTime: string | null): void {
  load();
  const review = state.data.reviews[location]?.find((r) => r.id === reviewId);
  if (!review) return;
  review.responded = true;
  review.replyText = comment;
  review.responseTime = updateTime ?? new Date().toISOString();
  scheduleSave();
}

function logMemory(when: string): void {
  const m = process.memoryUsage();
  console.log(`memory (${when}): rss ${Math.round(m.rss / 1e6)} MB, heap ${Math.round(m.heapUsed / 1e6)}/${Math.round(m.heapTotal / 1e6)} MB`);
}

function amsterdamDayHour(now: Date): { day: string; hour: number } {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/Amsterdam",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    hourCycle: "h23",
  }).formatToParts(now);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
  return { day: `${get("year")}-${get("month")}-${get("day")}`, hour: Number(get("hour")) };
}

/** Background schedule: the first fetch shortly after start (full when
 * nothing is stored or the last full fetch is over a day old), then every
 * 10 minutes the new reviews, and a full fetch at 03:00 and 05:00. */
export function scheduleReviewStore(): void {
  load();
  const tick = async () => {
    try {
      const { day, hour } = amsterdamDayHour(new Date());
      const fullDue = FULL_HOURS.includes(hour) && !fullDoneFor.has(`${day}-${hour}`);
      const stale = !state.lastFullAt || Date.now() - Date.parse(state.lastFullAt) > 26 * 3600_000;
      if (fullDue || !hasData() || stale) {
        fullDoneFor.add(`${day}-${hour}`);
        await exclusive(fullRefresh);
      } else {
        await exclusive(incrementalRefresh);
        logMemory("update");
      }
    } catch (err) {
      console.error("review store: scheduled refresh failed:", (err as Error).message);
      reportFetchProblems([(err as Error).message]);
    }
  };
  setTimeout(() => void tick(), 60_000);
  setInterval(() => void tick(), INCREMENTAL_EVERY_MS);
}

/** A full fetch now (tests, and for an admin action later). */
export function runFullRefresh(): Promise<void> {
  load();
  return exclusive(fullRefresh);
}

/** For tests: replace the state (and skip the file). */
export function __setStateForTests(next: StoreFile): void {
  loaded = true;
  state = next;
}
