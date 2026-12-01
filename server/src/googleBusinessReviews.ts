import type { OAuth2Client } from "google-auth-library";
import type { DiscoveredLocation, InternalLocationId } from "./googleBusinessProfile.js";

// Review content (text, rating, reply status) isn't available through any
// of the modern Business Profile APIs — only through the legacy "Google My
// Business API v4" (mybusiness.googleapis.com/v4). That API has no public
// discovery document anymore (removed from Google's directory), so it
// can't be called through the typed googleapis client the rest of this
// file uses — it's a raw authenticated HTTPS request instead. Untested
// against real production access as of writing: a 403/404 here most
// likely means this legacy product needs enabling separately from the
// newer Business Profile API approval that unlocked everything else.

interface GbpStarRating {
  starRating?: "ONE" | "TWO" | "THREE" | "FOUR" | "FIVE";
}

interface GbpReview {
  /** "accounts/…/locations/…/reviews/…" */
  name?: string;
  reviewId: string;
  reviewer?: { displayName?: string };
  starRating?: GbpStarRating["starRating"];
  comment?: string;
  createTime?: string;
  updateTime?: string;
  reviewReply?: { comment?: string; updateTime?: string };
}

interface GbpReviewsListResponse {
  reviews?: GbpReview[];
  averageRating?: number;
  totalReviewCount?: number;
  nextPageToken?: string;
}

const STAR_MAP: Record<string, number> = {
  ONE: 1,
  TWO: 2,
  THREE: 3,
  FOUR: 4,
  FIVE: 5,
};

export interface BusinessReview {
  id: string;
  reviewer: string;
  rating: number;
  text: string;
  createTime: string | null;
  updateTime: string | null;
  responded: boolean;
  responseTime: string | null;
  replyText: string | null;
}

/** Lists reviews for one location, newest-updated first. `maxPages` bounds
 * how far pagination goes — unbounded (the default) walks the complete
 * history, which is fine for a one-off diagnostic call but wasteful for
 * every dashboard load, where only the last week or two ever matters. */
export async function listBusinessReviews(
  auth: OAuth2Client,
  accountName: string,
  googleLocationId: string,
  maxPages = Infinity,
): Promise<BusinessReview[]> {
  return (await listBusinessReviewsWithTotal(auth, accountName, googleLocationId, maxPages)).reviews;
}

export interface ReviewListing {
  reviews: BusinessReview[];
  /** Google's own count for the location, when it reports one. */
  totalReviewCount: number | null;
  /** Pagination stopped at maxPages with more pages left. */
  truncated: boolean;
}

async function listBusinessReviewsWithTotal(
  auth: OAuth2Client,
  accountName: string,
  googleLocationId: string,
  maxPages: number,
  /** ISO time: stop paging once a page ends with a review last updated
   * before this — the list is newest-updated first, so nothing after it
   * can be newer. */
  stopBefore?: string,
): Promise<ReviewListing> {
  const { token } = await auth.getAccessToken();
  if (!token) throw new Error("No access token available");

  const reviews: BusinessReview[] = [];
  let pageToken: string | undefined;
  let pages = 0;
  let totalReviewCount: number | null = null;

  do {
    const url = new URL(
      `https://mybusiness.googleapis.com/v4/${accountName}/${googleLocationId}/reviews`,
    );
    url.searchParams.set("orderBy", "updateTime desc");
    url.searchParams.set("pageSize", "50");
    if (pageToken) url.searchParams.set("pageToken", pageToken);

    const res = await fetch(url, {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!res.ok) {
      throw new Error(
        `Business Profile reviews request failed: ${res.status} ${await res.text()}`,
      );
    }
    const data = (await res.json()) as GbpReviewsListResponse;
    pages++;
    if (typeof data.totalReviewCount === "number") totalReviewCount = data.totalReviewCount;

    for (const r of data.reviews ?? []) {
      if (r.name) reviewResourceNames.set(r.reviewId, r.name);
      reviews.push({
        id: r.reviewId,
        reviewer: r.reviewer?.displayName ?? "Anoniem",
        rating: r.starRating ? (STAR_MAP[r.starRating] ?? 0) : 0,
        text: r.comment ?? "",
        createTime: r.createTime ?? null,
        updateTime: r.updateTime ?? null,
        responded: Boolean(r.reviewReply),
        responseTime: r.reviewReply?.updateTime ?? null,
        replyText: r.reviewReply?.comment ?? null,
      });
    }
    pageToken = data.nextPageToken ?? undefined;
    const oldest = data.reviews?.[data.reviews.length - 1]?.updateTime;
    if (stopBefore && oldest && oldest < stopBefore) break;
  } while (pageToken && pages < maxPages);

  return { reviews, totalReviewCount, truncated: Boolean(pageToken) };
}

/** Reviews from the last `withinDays` for every location we have a
 * matched internal id for — the live source for "Nieuwe reviews deze
 * week", reactieratio, and the 5★/1–2★ split, none of which Places could
 * answer reliably (5-review cap, relevance ranking instead of recency, no
 * reply status at all). Two pages (100 reviews) per location is ample
 * margin for a single coffeeshop's weekly/biweekly review volume, so this
 * stays cheap even though the full history can run into the hundreds.
 *
 * A review counts as "recent" when EITHER its createTime or its
 * updateTime falls in the window — not createTime alone. A review posted
 * well outside the window but edited (or freshly replied to) inside it
 * would otherwise be dropped before the frontend ever sees it, which is
 * exactly the kind of activity worth surfacing in the feed; Google's own
 * Business Profile UI does the same (it sorts/flags by last-updated, not
 * original post date). The weekly stats bucketing in useDashboardData
 * still keys off createTime specifically, so "nieuwe reviews deze week"
 * keeps meaning newly-posted, not newly-edited.
 *
 * Fetches are isolated per location (Promise.allSettled, not
 * Promise.all): one location erroring — a quota hiccup, a location not
 * yet matched on Google's side, anything — must not wipe out data for
 * every other location that fetched fine. A location that failed is just
 * absent from the result, same as one Google hasn't returned data for;
 * the frontend already treats "missing" as "fall back for this one". */
export async function getRecentBusinessReviews(
  auth: OAuth2Client,
  locations: DiscoveredLocation[],
  withinDays = 14,
): Promise<Partial<Record<InternalLocationId, BusinessReview[]>>> {
  const cutoff = Date.now() - withinDays * 24 * 60 * 60 * 1000;

  const settled = await Promise.allSettled(
    locations
      .filter((loc) => loc.internalId)
      .map(async (loc) => {
        const all = await listBusinessReviews(
          auth,
          loc.accountName,
          loc.googleLocationId,
          2,
        );
        const recent = all.filter((r) => {
          const created = r.createTime ? new Date(r.createTime).getTime() : 0;
          const updated = r.updateTime ? new Date(r.updateTime).getTime() : 0;
          return created >= cutoff || updated >= cutoff;
        });
        return [loc.internalId as InternalLocationId, recent] as const;
      }),
  );

  const out: Partial<Record<InternalLocationId, BusinessReview[]>> = {};
  for (const result of settled) {
    if (result.status === "fulfilled") {
      const [id, recent] = result.value;
      out[id] = recent;
    } else {
      console.error("getRecentBusinessReviews: one location failed:", result.reason);
    }
  }
  return out;
}

/** Google answered 404 for one review on every address we tried. */
export class ReviewNotFoundError extends Error {}

// The full resource name Google lists each review under
// ("accounts/…/locations/…/reviews/…"), by review id. Replies go to exactly
// that address rather than one rebuilt from the location — some reviews
// answered 404 on the rebuilt one while Google's own interface could reply.
const reviewResourceNames = new Map<string, string>();

/** Where a review can be addressed: the name Google listed it under first
 * (when known), then the address built from location + id. */
function reviewPaths(accountName: string, googleLocationId: string, reviewId: string): string[] {
  const built = `${accountName}/${googleLocationId}/reviews/${encodeURIComponent(reviewId)}`;
  const listed = reviewResourceNames.get(reviewId);
  return [...new Set([listed, built].filter((p): p is string => Boolean(p)))];
}

const V4 = "https://mybusiness.googleapis.com/v4";

/** Tries each address for a review in turn; a 404 moves on to the next.
 * Throws ReviewNotFoundError when every one answered 404. */
async function onReview(
  auth: OAuth2Client,
  accountName: string,
  googleLocationId: string,
  reviewId: string,
  suffix: string,
  init: RequestInit,
  what: string,
  /** A 404 is an expected answer (existence check): don't log it as an error. */
  quiet404 = false,
): Promise<Response> {
  const { token } = await auth.getAccessToken();
  if (!token) throw new Error("No access token available");
  const paths = reviewPaths(accountName, googleLocationId, reviewId);
  for (const path of paths) {
    const res = await fetch(`${V4}/${path}${suffix}`, {
      ...init,
      headers: { ...(init.headers as Record<string, string>), Authorization: `Bearer ${token}` },
    });
    if (res.status === 404) continue;
    if (!res.ok) throw new Error(`${what} failed: ${res.status} ${await res.text()}`);
    return res;
  }
  if (!quiet404) console.error(`${what}: 404 for review ${reviewId} on ${paths.join(" and ")}`);
  throw new ReviewNotFoundError(`Review not found at Google (${paths.length} address(es) tried)`);
}

/** The owner reply currently on one review, straight from Google (null
 * when there is none) — checked right before a bulk reply, so a reply
 * someone posted elsewhere in the meantime is never overwritten. */
export async function getCurrentReply(
  auth: OAuth2Client,
  accountName: string,
  googleLocationId: string,
  reviewId: string,
): Promise<string | null> {
  const res = await onReview(auth, accountName, googleLocationId, reviewId, "", { method: "GET" }, "Review request");
  const data = (await res.json()) as { reviewReply?: { comment?: string } };
  return data.reviewReply?.comment ?? null;
}

/** Posts (or overwrites) the owner reply on one review — a PUT to Google's
 * reply sub-resource upserts it, so this doubles as "edit my reply" when
 * called again with new text. This writes directly to the public Google
 * listing: there's no draft/preview step on Google's side, only whatever
 * confirmation the caller adds before invoking this. */
export async function replyToReview(
  auth: OAuth2Client,
  accountName: string,
  googleLocationId: string,
  reviewId: string,
  comment: string,
): Promise<{ comment: string; updateTime: string | null }> {
  const res = await onReview(
    auth,
    accountName,
    googleLocationId,
    reviewId,
    "/reply",
    { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ comment }) },
    "Review reply request",
  );
  const data = (await res.json()) as { comment?: string; updateTime?: string };
  return { comment: data.comment ?? comment, updateTime: data.updateTime ?? null };
}

/** Whether Google still knows one review when asked for it directly:
 * true, false (404 on every address), or null when that couldn't be told. */
export async function reviewExists(
  auth: OAuth2Client,
  accountName: string,
  googleLocationId: string,
  reviewId: string,
): Promise<boolean | null> {
  try {
    await onReview(auth, accountName, googleLocationId, reviewId, "", { method: "GET" }, "Review check", true);
    return true;
  } catch (err) {
    return err instanceof ReviewNotFoundError ? false : null;
  }
}

/** The link Google gives for answering a review in its own interface
 * ("reviewReplyUrl"). Some reviews can be read through the API but not
 * replied to (PUT …/reply answers 404 while GET works); for those, this
 * link is the way to reply. Only Google https links are passed on. */
export async function getReviewReplyUrl(
  auth: OAuth2Client,
  accountName: string,
  googleLocationId: string,
  reviewId: string,
): Promise<string | null> {
  try {
    const res = await onReview(auth, accountName, googleLocationId, reviewId, "", { method: "GET" }, "Review request");
    const url = ((await res.json()) as { reviewReplyUrl?: unknown }).reviewReplyUrl;
    if (typeof url !== "string") return null;
    const host = new URL(url).hostname;
    return url.startsWith("https://") && (host === "google.com" || host.endsWith(".google.com")) ? url : null;
  } catch {
    return null;
  }
}

/** For the admin diagnostic page: what Google answers for one review on
 * each address, plus how the review list names it. Read-only. */
export async function diagnoseReview(
  auth: OAuth2Client,
  accountName: string,
  googleLocationId: string,
  reviewId: string,
) {
  const { token } = await auth.getAccessToken();
  if (!token) throw new Error("No access token available");
  const listedName = reviewResourceNames.get(reviewId) ?? null;
  const tried = [];
  for (const path of reviewPaths(accountName, googleLocationId, reviewId)) {
    const res = await fetch(`${V4}/${path}`, { headers: { Authorization: `Bearer ${token}` } });
    const body = await res.text();
    tried.push({ path, status: res.status, body: body.slice(0, 3000) });
  }
  return { reviewId, listedName, listedNameDiffers: listedName !== null && !listedName.endsWith(`/reviews/${reviewId}`), tried };
}

export interface AllBusinessReviews {
  reviews: Partial<Record<InternalLocationId, BusinessReview[]>>;
  /** Per location: whether this fetch is known to hold the location's
   * whole list. Google's v4 API sometimes serves an older or partial copy,
   * so a fetch with fewer reviews than Google's own total — or cut off at
   * the page limit — must not be read as "the missing ones were removed". */
  complete: Partial<Record<InternalLocationId, boolean>>;
}

/** The complete review history (not just a recent window) for every
 * location we have a matched internal id for — backs the "Alle reviews"
 * page, which is explicitly meant to be the full list rather than a
 * recency-capped feed. 200 pages (10,000 reviews) per location is a safety
 * bound against pagination running away, not an expected ceiling; hitting
 * it marks the fetch incomplete. (It was 40 pages — 2,000 — until
 * Coffeeshop Sloterdijk turned out to have more than that.)
 *
 * Same per-location fault isolation as getRecentBusinessReviews — one
 * location erroring must not blank out the others. */
/** One location's reviews: everything (no `stopBefore`, up to 10,000), or
 * only the newest-updated ones down to `stopBefore`. Also reports whether
 * a full listing holds the location's whole list. */
export async function fetchLocationReviews(
  auth: OAuth2Client,
  loc: DiscoveredLocation,
  stopBefore?: string,
): Promise<{ reviews: BusinessReview[]; complete: boolean }> {
  const listing = await listBusinessReviewsWithTotal(auth, loc.accountName, loc.googleLocationId, 200, stopBefore);
  const complete =
    !stopBefore &&
    !listing.truncated &&
    (listing.totalReviewCount === null || listing.reviews.length >= listing.totalReviewCount);
  return { reviews: listing.reviews, complete };
}

/** The reviews created or updated since `sinceIso`, per location — only
 * the newest pages, not the whole history. For the report and "Reviews
 * mailen", which only need a period (the full history of every location
 * pushed the server past its memory limit while making a report). */
export async function getBusinessReviewsSince(
  auth: OAuth2Client,
  locations: DiscoveredLocation[],
  sinceIso: string,
): Promise<AllBusinessReviews> {
  const settled = await Promise.allSettled(
    locations
      .filter((loc) => loc.internalId)
      .map(async (loc) => {
        const listing = await listBusinessReviewsWithTotal(auth, loc.accountName, loc.googleLocationId, 200, sinceIso);
        const recent = listing.reviews.filter(
          (r) => (r.createTime ?? "") >= sinceIso || (r.updateTime ?? "") >= sinceIso,
        );
        return [loc.internalId as InternalLocationId, recent] as const;
      }),
  );
  const out: AllBusinessReviews = { reviews: {}, complete: {} };
  for (const result of settled) {
    if (result.status === "fulfilled") out.reviews[result.value[0]] = result.value[1];
    else console.error("getBusinessReviewsSince: one location failed:", result.reason);
  }
  return out;
}

export async function getAllBusinessReviews(
  auth: OAuth2Client,
  locations: DiscoveredLocation[],
  maxPagesPerLocation = 200,
): Promise<AllBusinessReviews> {
  const settled = await Promise.allSettled(
    locations
      .filter((loc) => loc.internalId)
      .map(async (loc) => {
        const listing = await listBusinessReviewsWithTotal(
          auth,
          loc.accountName,
          loc.googleLocationId,
          maxPagesPerLocation,
        );
        return [loc.internalId as InternalLocationId, listing] as const;
      }),
  );

  const out: AllBusinessReviews = { reviews: {}, complete: {} };
  for (const result of settled) {
    if (result.status === "fulfilled") {
      const [id, listing] = result.value;
      out.reviews[id] = listing.reviews;
      const complete =
        !listing.truncated &&
        (listing.totalReviewCount === null || listing.reviews.length >= listing.totalReviewCount);
      out.complete[id] = complete;
      if (!complete) {
        console.warn(
          `getAllBusinessReviews: ${id} incomplete (${listing.reviews.length} of ` +
            `${listing.totalReviewCount ?? "?"}${listing.truncated ? ", page limit reached" : ""}) — ` +
            "removal detection skipped for this fetch",
        );
      }
    } else {
      console.error("getAllBusinessReviews: one location failed:", result.reason);
    }
  }
  return out;
}
