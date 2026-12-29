import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { InternalLocationId } from "./googleBusinessProfile.js";
import { clearAlert, raiseAlert } from "./alerts.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const DATA_DIR = join(__dirname, "..", ".data");
const CACHE_FILE = join(DATA_DIR, "places-cache.json");

// Interim data source: the Places API (New) needs only an API key (no
// OAuth, no manual Google approval) and can already surface a location's
// real average rating, total review count, and (an approximation of)
// recent review volume while we wait on Business Profile API access. It
// never exposes reply/response status — that's exclusive to the v4
// Reviews API — so response-ratio stays mock until then.
//
// Text search matches across the whole of Google Maps, not just listings
// the account manages — a vague query can silently match a different,
// unrelated business. Only query locations where we have the exact name
// + full address confirmed by the user; a name-only guess is not safe
// enough to trust the resulting rating/review numbers.
const SEARCH_QUERIES: Partial<Record<InternalLocationId, string>> = {
  centrum: "Coffeeshop BIJ Amsterdam, Bonairestraat 78, 1058 XL Amsterdam",
  sloterdijk: "Coffeeshop Sloterdijk, Humberweg 2, 1043 AC Amsterdam",
  west: "Boerejongens West, Baarsjesweg 239, 1058 AA Amsterdam",
  boerejongens: "Boerejongens Coffeeshop, Utrechtsestraat 21, 1017 VH Amsterdam",
  almere: "Boerejongens Almere, Grote Markt 23, 1315 JA Almere",
  amsterdamgenetics: "Amsterdam Genetics, Humberweg 6, 1043 AC Amsterdam",
};

/** Only fetch locations we have a verified query for — see note above. */
export const ACTIVE_LOCATIONS = Object.keys(SEARCH_QUERIES) as InternalLocationId[];

interface PlaceCache {
  [locationId: string]: { placeId: string; resolvedAt: string };
}

function loadCache(): PlaceCache {
  if (!existsSync(CACHE_FILE)) return {};
  try {
    return JSON.parse(readFileSync(CACHE_FILE, "utf-8")) as PlaceCache;
  } catch {
    return {};
  }
}

function saveCache(cache: PlaceCache): void {
  if (!existsSync(DATA_DIR)) mkdirSync(DATA_DIR, { recursive: true });
  writeFileSync(CACHE_FILE, JSON.stringify(cache, null, 2), "utf-8");
}

function requireApiKey(): string {
  const key = process.env.GOOGLE_PLACES_API_KEY;
  if (!key) throw new Error("Missing required env var: GOOGLE_PLACES_API_KEY");
  return key;
}

async function resolvePlaceId(
  locationId: InternalLocationId,
): Promise<string> {
  const query = SEARCH_QUERIES[locationId];
  if (!query) {
    throw new Error(`No verified Places query configured for "${locationId}"`);
  }

  const cache = loadCache();
  const cached = cache[locationId];
  if (cached) return cached.placeId;

  const res = await fetch("https://places.googleapis.com/v1/places:searchText", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Goog-Api-Key": requireApiKey(),
      "X-Goog-FieldMask": "places.id,places.displayName",
    },
    body: JSON.stringify({ textQuery: query }),
  });

  if (!res.ok) {
    throw new Error(`Places text search failed: ${res.status} ${await res.text()}`);
  }
  const data = (await res.json()) as { places?: { id: string }[] };
  const placeId = data.places?.[0]?.id;
  if (!placeId) {
    throw new Error(`No place found for "${query}"`);
  }

  cache[locationId] = { placeId, resolvedAt: new Date().toISOString() };
  saveCache(cache);
  return placeId;
}

export interface PlaceReview {
  authorName: string;
  rating: number;
  text: string;
  relativeTime: string;
  publishTime: string | null;
}

export interface PlaceSummary {
  rating: number | null;
  userRatingCount: number;
  reviews: PlaceReview[];
  /** How many of the (max 5) returned reviews were published in the last
   * 7 days. Not a true weekly count — see newReviewsCapped. */
  newReviewsLast7d: number;
  /** True when every review we got back is within the last 7 days AND we
   * hit the API's 5-review cap — there may be more we can't see, so
   * newReviewsLast7d is a floor, not an exact count. */
  newReviewsCapped: boolean;
}

interface PlaceDetailsResponse {
  rating?: number;
  userRatingCount?: number;
  reviews?: {
    authorAttribution?: { displayName?: string };
    rating?: number;
    text?: { text?: string };
    relativePublishTimeDescription?: string;
    publishTime?: string;
  }[];
}

const REVIEW_CAP = 5;
const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;

async function getPlaceDetails(placeId: string): Promise<PlaceSummary> {
  // Note: a `reviewsSort` query param does not exist on this REST binding
  // (confirmed by a live 400 from Google) despite some docs implying it
  // does — the API returns its default "most relevant" 5 reviews, which
  // may not be the most recent. newReviewsLast7d is still computed from
  // each review's real publishTime, just potentially less complete.
  const res = await fetch(`https://places.googleapis.com/v1/places/${placeId}`, {
    headers: {
      "X-Goog-Api-Key": requireApiKey(),
      "X-Goog-FieldMask": "rating,userRatingCount,reviews",
    },
  });

  if (!res.ok) {
    throw new Error(`Place details failed: ${res.status} ${await res.text()}`);
  }
  return toSummary((await res.json()) as PlaceDetailsResponse);
}

function toSummary(data: PlaceDetailsResponse): PlaceSummary {
  const reviews: PlaceReview[] = (data.reviews ?? []).map((r) => ({
    authorName: r.authorAttribution?.displayName ?? "Anoniem",
    rating: r.rating ?? 0,
    text: r.text?.text ?? "",
    relativeTime: r.relativePublishTimeDescription ?? "",
    publishTime: r.publishTime ?? null,
  }));

  const now = Date.now();
  const newReviewsLast7d = reviews.filter(
    (r) => r.publishTime && now - new Date(r.publishTime).getTime() <= SEVEN_DAYS_MS,
  ).length;
  const newReviewsCapped = reviews.length >= REVIEW_CAP && newReviewsLast7d === reviews.length;

  return {
    rating: data.rating ?? null,
    userRatingCount: data.userRatingCount ?? 0,
    reviews,
    newReviewsLast7d,
    newReviewsCapped,
  };
}

// Isolated per location (Promise.allSettled, not Promise.all): one
// location's query failing to resolve (a typo, a brand-new address
// Places hasn't indexed cleanly yet, a transient quota error) must not
// take down live data for every other location that resolved fine. A
// location that failed is just absent from the result, same as a
// location nobody has set up a query for.
/** Second way to a location's rating: the text search itself can return
 * rating, count and reviews. Used when the details call for the cached
 * place id is refused — as it was for Almere (403 PERMISSION_DENIED) —
 * and it refreshes that cached id with what the search finds now. */
async function searchPlaceSummary(locationId: InternalLocationId): Promise<PlaceSummary> {
  const query = SEARCH_QUERIES[locationId];
  if (!query) throw new Error(`No verified Places query configured for "${locationId}"`);
  const res = await fetch("https://places.googleapis.com/v1/places:searchText", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Goog-Api-Key": requireApiKey(),
      "X-Goog-FieldMask": "places.id,places.rating,places.userRatingCount,places.reviews",
    },
    body: JSON.stringify({ textQuery: query }),
  });
  if (!res.ok) {
    throw new Error(`Places text search failed: ${res.status} ${await res.text()}`);
  }
  const data = (await res.json()) as { places?: (PlaceDetailsResponse & { id: string })[] };
  const place = data.places?.[0];
  if (!place) throw new Error(`No place found for "${query}"`);
  const cache = loadCache();
  if (cache[locationId]?.placeId !== place.id) {
    cache[locationId] = { placeId: place.id, resolvedAt: new Date().toISOString() };
    saveCache(cache);
  }
  return toSummary(place);
}

async function fetchAllPlacesSummaries(): Promise<
  Partial<Record<InternalLocationId, PlaceSummary>>
> {
  const settled = await Promise.allSettled(
    ACTIVE_LOCATIONS.map(async (id) => {
      try {
        const placeId = await resolvePlaceId(id);
        return [id, await getPlaceDetails(placeId)] as const;
      } catch (err) {
        console.warn(`places: details for ${id} failed, trying text search:`, (err as Error).message.split("\n")[0]);
        return [id, await searchPlaceSummary(id)] as const;
      }
    }),
  );

  const out: Partial<Record<InternalLocationId, PlaceSummary>> = {};
  const failed: string[] = [];
  settled.forEach((result, i) => {
    if (result.status === "fulfilled") {
      const [id, summary] = result.value;
      out[id] = summary;
    } else {
      console.error("getAllPlacesSummaries: one location failed:", result.reason);
      failed.push(`${ACTIVE_LOCATIONS[i]}: ${String((result.reason as Error)?.message ?? result.reason).replace(/\s+/g, " ").slice(0, 300)}`);
    }
  });
  if (failed.length > 0) {
    raiseAlert(
      "places",
      `Google Places geeft geen gegevens (${failed.length} van ${ACTIVE_LOCATIONS.length} locaties)`,
      "De officiële gemiddelde score per locatie komt van de Google Places API. Die weigert nu verzoeken; het dashboard rekent in de tussentijd met de eigen opgeslagen reviews. " +
        "Controleer in Google Cloud Console de betaalgegevens (Billing), of Places API (New) aanstaat, en de beperkingen op de API-sleutel.\n\n" +
        failed.join("\n"),
    );
  } else {
    clearAlert("places");
  }
  return out;
}

// ---- 6-hour buffer ----
// Every Places details call is billed (beyond Google's monthly free
// requests), and every dashboard load used to make six of them. Ratings
// and counts barely move within hours, so the summaries are fetched at
// most once per 6 hours and kept on the volume (a restart or deploy
// doesn't refetch). A round where a location failed is kept for only 15
// minutes, so it's retried soon without hammering Google during an outage.
const SUMMARY_FILE = join(DATA_DIR, "places-summary.json");
const FRESH_MS = 6 * 60 * 60 * 1000;
const RETRY_MS = 15 * 60 * 1000;

type Summaries = Partial<Record<InternalLocationId, PlaceSummary>>;
interface StoredSummaries {
  fetchedAt: string;
  complete: boolean;
  data: Summaries;
}

let stored: StoredSummaries | null | undefined;
let inFlight: Promise<Summaries> | null = null;

function loadStored(): StoredSummaries | null {
  if (stored !== undefined) return stored;
  stored = null;
  if (existsSync(SUMMARY_FILE)) {
    try {
      stored = JSON.parse(readFileSync(SUMMARY_FILE, "utf-8")) as StoredSummaries;
    } catch {
      // Unreadable: fetch afresh.
    }
  }
  return stored;
}

function saveStored(value: StoredSummaries): void {
  stored = value;
  try {
    if (!existsSync(DATA_DIR)) mkdirSync(DATA_DIR, { recursive: true });
    writeFileSync(SUMMARY_FILE, JSON.stringify(value), "utf-8");
  } catch (err) {
    console.error("places: saving summaries failed:", (err as Error).message);
  }
}

export async function getAllPlacesSummaries(): Promise<Summaries> {
  const current = loadStored();
  if (current) {
    const age = Date.now() - Date.parse(current.fetchedAt);
    if (age < (current.complete ? FRESH_MS : RETRY_MS)) return current.data;
  }
  // Several dashboards loading at once share one round of calls.
  if (!inFlight) {
    inFlight = fetchAllPlacesSummaries()
      .then((data) => {
        const complete = ACTIVE_LOCATIONS.every((id) => data[id]);
        // A round that got nothing keeps the last good data on screen.
        const keep = Object.keys(data).length === 0 && current ? current.data : data;
        saveStored({ fetchedAt: new Date().toISOString(), complete, data: keep });
        return keep;
      })
      .finally(() => {
        inFlight = null;
      });
  }
  return inFlight;
}
