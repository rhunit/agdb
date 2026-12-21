import type {
  LocationId,
  LogType,
  ReviewGrowthWeek,
  SearchViewsWeek,
  WeeklyLogEntry,
} from "../types";
import { classifyServerError, clearApiFailure, recordApiFailure } from "./apiFailures";
import { isRefreshing } from "./refresh";

const API_BASE = import.meta.env.VITE_API_BASE_URL as string | undefined;

export interface LiveLocation {
  internalId: LocationId | null;
  googleLocationId: string;
  name: string;
}

export interface LivePlaceSummary {
  rating: number | null;
  userRatingCount: number;
  reviews: {
    authorName: string;
    rating: number;
    text: string;
    relativeTime: string;
    publishTime: string | null;
  }[];
  newReviewsLast7d: number;
  newReviewsCapped: boolean;
}

export interface LiveBusinessReview {
  id: string;
  reviewer: string;
  rating: number;
  text: string;
  createTime: string | null;
  responded: boolean;
  replyText: string | null;
  responseTime: string | null;
}

/** True whenever VITE_API_BASE_URL is set at all — including to an empty
 * string, which means "same origin" for a combined deploy where the
 * backend serves this build itself (see app/.env.production). Lets the
 * app run standalone on mock data with zero setup when the var is unset
 * entirely, and switch on live data once a backend exists. */
export function hasLiveBackend(): boolean {
  return API_BASE !== undefined;
}

// Long enough for the full-history fetch on a small instance, short
// enough that a hung backend turns into a visible error instead of a
// spinner that never stops.
const DEFAULT_TIMEOUT_MS = 60_000;

/** GET + JSON parse with a timeout. Never throws: returns null on any
 * failure (callers keep their existing null fallback) but records why in
 * ./apiFailures, which is what the error banner and error states read. */
async function getJson<T>(path: string, timeoutMs = DEFAULT_TIMEOUT_MS): Promise<T | null> {
  try {
    const res = await fetch(`${API_BASE}${path}`, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) {
      const body = (await res.json().catch(() => null)) as { error?: string } | null;
      const message = body?.error ?? `HTTP ${res.status}`;
      recordApiFailure(path, classifyServerError(res.status, message), message);
      return null;
    }
    const data = (await res.json()) as T;
    clearApiFailure(path);
    return data;
  } catch (err) {
    const timedOut = err instanceof DOMException && err.name === "TimeoutError";
    recordApiFailure(
      path,
      timedOut ? "timeout" : "network",
      timedOut ? `Geen antwoord binnen ${timeoutMs / 1000} s` : String(err),
    );
    return null;
  }
}

export async function fetchLiveLocations(): Promise<LiveLocation[] | null> {
  if (!hasLiveBackend()) return null;
  return getJson<LiveLocation[]>("/api/locations");
}

function weekSortKey(week: string): number {
  return Number(week.replace(/\D/g, "")) || 0;
}

export async function fetchLiveSearchViews(): Promise<SearchViewsWeek[] | null> {
  if (!hasLiveBackend()) return null;
  const raw = await getJson<Record<string, Record<LocationId, number>>>("/api/search-views");
  if (!raw) return null;
  return Object.entries(raw)
    .map(([week, byLocation]) => ({ week, ...byLocation }))
    .sort((a, b) => weekSortKey(a.week) - weekSortKey(b.week));
}

export async function fetchLivePlacesSummary(): Promise<Partial<
  Record<LocationId, LivePlaceSummary>
> | null> {
  if (!hasLiveBackend()) return null;
  return getJson<Partial<Record<LocationId, LivePlaceSummary>>>("/api/places-summary");
}

/** Week-over-week new-review counts, derived server-side from weekly
 * snapshots of each location's total review count (see
 * server/src/placesHistoryStore.ts). Only as many weeks as have actually
 * been snapshotted come back — sparse until the dashboard has been open
 * across enough weeks to build up history. */
export async function fetchLiveReviewGrowth(): Promise<ReviewGrowthWeek[] | null> {
  if (!hasLiveBackend()) return null;
  const raw = await getJson<Record<string, Partial<Record<LocationId, number>>>>(
    "/api/places-review-growth",
  );
  if (!raw) return null;
  return Object.entries(raw)
    .map(([week, byLocation]) => ({
      week,
      centrum: byLocation.centrum ?? 0,
      sloterdijk: byLocation.sloterdijk ?? 0,
      west: byLocation.west ?? 0,
      boerejongens: byLocation.boerejongens ?? 0,
      almere: byLocation.almere ?? 0,
      amsterdamgenetics: byLocation.amsterdamgenetics ?? 0,
    }))
    .sort((a, b) => weekSortKey(a.week) - weekSortKey(b.week));
}

/** Reviews from the last two weeks per location via the legacy v4
 * Business Profile API — complete and correctly time-ordered, unlike the
 * Places-based summary. The authoritative source for "Nieuwe reviews",
 * reactieratio, and the 5★/1–2★ split when available. */
export async function fetchLiveBusinessReviews(): Promise<Partial<
  Record<LocationId, LiveBusinessReview[]>
> | null> {
  if (!hasLiveBackend()) return null;
  return getJson<Partial<Record<LocationId, LiveBusinessReview[]>>>(
    `/api/business-reviews${isRefreshing() ? "?refresh=1" : ""}`,
  );
}

/** The complete review history per location (not just the recent window
 * fetchLiveBusinessReviews uses) — backs the "Alle reviews" page. */
export async function fetchLiveAllBusinessReviews(): Promise<Partial<
  Record<LocationId, LiveBusinessReview[]>
> | null> {
  if (!hasLiveBackend()) return null;
  // Pulls every review for every location — noticeably slower than the
  // other calls, so it gets a longer timeout before counting as hung.
  return getJson<Partial<Record<LocationId, LiveBusinessReview[]>>>(
    `/api/business-reviews-all${isRefreshing() ? "?refresh=1" : ""}`,
    // Up to 10,000 reviews per location now (Sloterdijk alone has more
    // than 2,000), fetched 50 at a time.
    240_000,
  );
}

export async function fetchLiveWeeklyLog(): Promise<WeeklyLogEntry[] | null> {
  if (!hasLiveBackend()) return null;
  return getJson<WeeklyLogEntry[]>("/api/weekly-log");
}

/** A review we'd previously fetched with different text/rating, now seen
 * with a moved updateTime — detected server-side by diffing against our
 * own snapshots (see server/src/reviewHistoryStore.ts). Google's API has
 * no edit-history endpoint, so this only ever covers edits that happened
 * after the backend started watching, never anything from before. */
export interface ReviewEdit {
  id: string;
  reviewId: string;
  location: LocationId;
  reviewer: string;
  previousRating: number;
  previousText: string;
  previousUpdateTime: string | null;
  newRating: number;
  newText: string;
  newUpdateTime: string | null;
  detectedAt: string;
}

/** A review we'd previously fetched that's simply gone from a later full
 * fetch — Google gives no reason or deletion log, so this can't say
 * whether Google removed it or the reviewer withdrew it, only that it's
 * gone, and only from the point the backend started watching onward. */
export interface RemovedReview {
  id: string;
  reviewId: string;
  location: LocationId;
  reviewer: string;
  rating: number;
  text: string;
  createTime: string | null;
  lastSeenUpdateTime: string | null;
  detectedAt: string;
}

export async function fetchReviewEdits(): Promise<ReviewEdit[] | null> {
  if (!hasLiveBackend()) return null;
  return getJson<ReviewEdit[]>("/api/review-edits");
}

export async function fetchRemovedReviews(): Promise<RemovedReview[] | null> {
  if (!hasLiveBackend()) return null;
  return getJson<RemovedReview[]>("/api/review-removals");
}

export interface NewWeeklyLogEntry {
  location: LocationId;
  type: LogType;
  submitter: string;
  note: string;
}

export type SubmitWeeklyLogResult =
  | { ok: true; entry: WeeklyLogEntry }
  | { ok: false; error: string };

/** Who sent a reply through the dashboard, and when — see
 * server/src/replyLogStore.ts. */
export interface ReplyLogEntry {
  reviewId: string;
  location: LocationId;
  username: string;
  repliedAt: string;
  /** Sent through "Bulk beantwoorden". */
  bulk?: boolean;
}

export async function fetchReplyLog(): Promise<ReplyLogEntry[] | null> {
  if (!hasLiveBackend()) return null;
  return getJson<ReplyLogEntry[]>("/api/reply-log");
}

export type SubmitReviewReplyResult =
  | { ok: true; logged: ReplyLogEntry | null }
  | { ok: false; error: string; alreadyReplied?: string; notFound?: boolean; replyUrl?: string };

/** Posts the owner reply to one review — this goes straight to the public
 * Google listing the moment the request succeeds, there's no draft state
 * on Google's side. Any "are you sure" step has to happen before this is
 * called. */
export async function submitReviewReply(
  location: LocationId,
  googleReviewId: string,
  comment: string,
  options: { bulk?: boolean; onlyIfUnanswered?: boolean } = {},
): Promise<SubmitReviewReplyResult> {
  if (!hasLiveBackend()) {
    return { ok: false, error: "Geen backend geconfigureerd." };
  }
  try {
    const res = await fetch(
      `${API_BASE}/api/business-reviews/${location}/${googleReviewId}/reply`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ comment, ...options }),
      },
    );
    if (!res.ok) {
      const body = (await res.json().catch(() => null)) as {
        error?: string;
        alreadyReplied?: boolean;
        replyText?: string;
        notFound?: boolean;
        replyUrl?: string | null;
      } | null;
      return {
        ok: false,
        error: body?.error ?? `Versturen mislukt (${res.status}).`,
        ...(body?.alreadyReplied ? { alreadyReplied: body.replyText ?? "" } : {}),
        ...(body?.notFound ? { notFound: true } : {}),
        ...(body?.replyUrl ? { replyUrl: body.replyUrl } : {}),
      };
    }
    const body = (await res.json().catch(() => null)) as { logged?: ReplyLogEntry | null } | null;
    return { ok: true, logged: body?.logged ?? null };
  } catch {
    return { ok: false, error: "Kon de server niet bereiken." };
  }
}

export async function submitWeeklyLogEntry(
  input: NewWeeklyLogEntry,
): Promise<SubmitWeeklyLogResult> {
  if (!hasLiveBackend()) {
    return { ok: false, error: "Geen backend geconfigureerd." };
  }
  try {
    const res = await fetch(`${API_BASE}/api/weekly-log`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(input),
    });
    if (!res.ok) {
      const body = (await res.json().catch(() => null)) as { error?: string } | null;
      return { ok: false, error: body?.error ?? `Opslaan mislukt (${res.status}).` };
    }
    return { ok: true, entry: (await res.json()) as WeeklyLogEntry };
  } catch {
    return { ok: false, error: "Kon de server niet bereiken." };
  }
}

export interface ReportSummaryReviewInput {
  reviewer: string;
  rating: number;
  text: string;
  createTime: string | null;
}

export interface ReportSummaryResult {
  compliments: string;
  concerns: string;
  closing: string;
}

export type GenerateReportSummaryResult =
  | { ok: true; summary: ReportSummaryResult }
  | { ok: false; error: string };

/** Whether the AI-written narrative section on the Rapportage page can be
 * generated at all — the backend only has this configured when
 * OPENAI_API_KEY is set, so the frontend checks first rather than
 * letting someone click the button into a guaranteed failure. */
export async function fetchReportSummaryAvailable(): Promise<boolean> {
  if (!hasLiveBackend()) return false;
  try {
    const res = await fetch(`${API_BASE}/api/report-summary-available`);
    if (!res.ok) return false;
    const body = (await res.json()) as { available: boolean };
    return body.available;
  } catch {
    return false;
  }
}

/** Generates the narrative compliments/concerns/closing text for one
 * location and period — on demand only (never automatic), since this is
 * a paid OpenAI API call. Grounded strictly in the `reviews` passed in. */
export async function generateReportSummary(
  locationName: string,
  periodLabel: string,
  reviews: ReportSummaryReviewInput[],
): Promise<GenerateReportSummaryResult> {
  if (!hasLiveBackend()) {
    return { ok: false, error: "Geen backend geconfigureerd." };
  }
  try {
    const res = await fetch(`${API_BASE}/api/report-summary`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ locationName, periodLabel, reviews }),
    });
    if (!res.ok) {
      const body = (await res.json().catch(() => null)) as { error?: string } | null;
      return { ok: false, error: body?.error ?? `Genereren mislukt (${res.status}).` };
    }
    return { ok: true, summary: (await res.json()) as ReportSummaryResult };
  } catch {
    return { ok: false, error: "Kon de server niet bereiken." };
  }
}

/** Texts for the Rapportage PDF export — see server/src/weekReport.ts. */
export interface WeekReportTexts {
  locations: Record<string, { narrative: string; categories: Record<string, string[]> }>;
}

export async function generateWeekReport(input: {
  periodLabel: string;
  locations: { id: string; name: string; reviews: { id: string; rating: number; text: string }[] }[];
}): Promise<{ ok: true; texts: WeekReportTexts } | { ok: false; error: string }> {
  if (!hasLiveBackend()) return { ok: false, error: "Geen backend geconfigureerd." };
  try {
    const res = await fetch(`${API_BASE}/api/week-report`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(input),
      signal: AbortSignal.timeout(120_000),
    });
    if (!res.ok) {
      const body = (await res.json().catch(() => null)) as { error?: string } | null;
      return { ok: false, error: body?.error ?? `Rapport-teksten maken mislukt (${res.status}).` };
    }
    return { ok: true, texts: (await res.json()) as WeekReportTexts };
  } catch {
    return { ok: false, error: "Kon de server niet bereiken." };
  }
}

export interface ChatMessage {
  role: "user" | "assistant";
  content: string;
}

export type SendChatMessageResult = { ok: true; reply: string } | { ok: false; error: string };

/** Whether the floating AI chat panel can be used at all — same
 * OPENAI_API_KEY as the Rapportage summary. */
export async function fetchAiChatAvailable(): Promise<boolean> {
  if (!hasLiveBackend()) return false;
  try {
    const res = await fetch(`${API_BASE}/api/ai-chat-available`);
    if (!res.ok) return false;
    const body = (await res.json()) as { available: boolean };
    return body.available;
  } catch {
    return false;
  }
}

/** Sends the whole conversation so far and gets the next assistant turn
 * back — nothing is persisted server-side, so the full history has to be
 * resent each time. `context` is an optional plain-text snapshot of the
 * aggregate dashboard stats currently on screen (see
 * ../lib/aiChatContext.ts) — never individual review text. */
export async function sendChatMessage(
  messages: ChatMessage[],
  context?: string,
): Promise<SendChatMessageResult> {
  if (!hasLiveBackend()) {
    return { ok: false, error: "Geen backend geconfigureerd." };
  }
  try {
    const res = await fetch(`${API_BASE}/api/ai-chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ messages, context }),
    });
    if (!res.ok) {
      const body = (await res.json().catch(() => null)) as { error?: string } | null;
      return { ok: false, error: body?.error ?? `Versturen mislukt (${res.status}).` };
    }
    const data = (await res.json()) as { reply: string };
    return { ok: true, reply: data.reply };
  } catch {
    return { ok: false, error: "Kon de server niet bereiken." };
  }
}

export type Permission = "reply" | "ai" | "admin" | "mail";

/** The logged-in account and what it may do — see server/src/accounts.ts. */
export interface Me {
  username: string;
  permissions: Permission[];
  /** Whether the AI reply draft is switched on server-side at all. */
  replyDraftAvailable: boolean;
}

export type SessionCheck =
  | { status: "ok"; me: Me }
  | { status: "unauthenticated" }
  | { status: "error" };

let sessionPromise: Promise<SessionCheck> | null = null;

/** Who's logged in — fetched once per page load and shared (the app's
 * login gate and every permission check read the same result). Not via
 * getJson: "not logged in" is the login page's job, not an error banner. */
export function loadSession(): Promise<SessionCheck> {
  sessionPromise ??= (async (): Promise<SessionCheck> => {
    try {
      const res = await fetch(`${API_BASE}/api/me`, { signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS) });
      if (res.status === 401) return { status: "unauthenticated" };
      if (!res.ok) return { status: "error" };
      return { status: "ok", me: (await res.json()) as Me };
    } catch {
      return { status: "error" };
    }
  })();
  return sessionPromise;
}

export async function fetchMe(): Promise<Me | null> {
  if (!hasLiveBackend()) return null;
  const session = await loadSession();
  return session.status === "ok" ? session.me : null;
}

export type LoginResult = { ok: true } | { ok: false; error: string };

export async function login(username: string, password: string): Promise<LoginResult> {
  try {
    const res = await fetch(`${API_BASE}/api/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username, password }),
      signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
    });
    if (!res.ok) {
      const body = (await res.json().catch(() => null)) as { error?: string } | null;
      return { ok: false, error: body?.error ?? `Inloggen mislukt (${res.status}).` };
    }
    return { ok: true };
  } catch {
    return { ok: false, error: "Kon de server niet bereiken. Probeer het zo opnieuw." };
  }
}

export async function logout(): Promise<void> {
  await fetch(`${API_BASE}/api/logout`, { method: "POST" }).catch(() => undefined);
}

export type GenerateReplyDraftResult = { ok: true; draft: string } | { ok: false; error: string };

/** A draft owner reply for one review, written per the business's reply
 * rules — only ever put in the text field to edit, never posted directly. */
export async function generateReplyDraft(input: {
  location: LocationId;
  reviewer: string;
  rating: number;
  text: string;
}): Promise<GenerateReplyDraftResult> {
  if (!hasLiveBackend()) {
    return { ok: false, error: "Geen backend geconfigureerd." };
  }
  try {
    const res = await fetch(`${API_BASE}/api/reply-draft`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(input),
      signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
    });
    if (!res.ok) {
      const body = (await res.json().catch(() => null)) as { error?: string } | null;
      return { ok: false, error: body?.error ?? `Genereren mislukt (${res.status}).` };
    }
    return { ok: true, draft: ((await res.json()) as { draft: string }).draft };
  } catch {
    return { ok: false, error: "Kon de server niet bereiken." };
  }
}

// ---- Gebruikers page (admin only) — see server/src/accounts.ts ----

export interface AccountListing {
  username: string;
  permissions: Permission[];
  /** superadmin and shared come from Northflank and can't be edited here. */
  source: "superadmin" | "shared" | "user";
  createdAt: string | null;
  createdBy: string | null;
}

export type AdminResult<T> = { ok: true; data: T } | { ok: false; error: string };

async function sendJson<T>(
  method: "POST" | "PATCH" | "PUT" | "DELETE",
  path: string,
  body?: unknown,
  timeoutMs = DEFAULT_TIMEOUT_MS,
): Promise<AdminResult<T>> {
  try {
    const res = await fetch(`${API_BASE}${path}`, {
      method,
      headers: body ? { "Content-Type": "application/json" } : undefined,
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    });
    const data = (await res.json().catch(() => null)) as (T & { error?: string }) | null;
    if (!res.ok) {
      return {
        ok: false,
        error:
          data?.error ??
          (res.status >= 500
            ? `De server gaf geen antwoord (${res.status}). Mogelijk duurde het te lang of werd de server net herstart; probeer het over een minuut opnieuw.`
            : `Opslaan mislukt (${res.status}).`),
      };
    }
    return { ok: true, data: data as T };
  } catch {
    return { ok: false, error: "Kon de server niet bereiken." };
  }
}

/** The notice at the top of the dashboard — see server/src/noticeStore.ts. */
export interface Notice {
  title: string;
  description: string;
  active: boolean;
  updatedAt: string | null;
  updatedBy: string | null;
}

export async function fetchNotice(): Promise<Notice | null> {
  if (!hasLiveBackend()) return null;
  return getJson<Notice>("/api/notice");
}

export function saveNotice(notice: Pick<Notice, "title" | "description" | "active">) {
  return sendJson<Notice>("PUT", "/api/admin/notice", notice);
}

/** "Weekrapport per e-mail" — see server/src/reportMail.ts. */
export interface ReportMailResult {
  at: string;
  ok: boolean;
  period: string;
  recipients: string[];
  sent: number;
  message: string;
  test: boolean;
}

export interface ReportMailStatus {
  enabled: boolean;
  recipients: string[];
  weekday: number;
  time: string;
  lastResult: ReportMailResult | null;
  updatedBy: string | null;
  /** RESEND_API_KEY is set on the server. */
  configured: boolean;
  nextRun: string | null;
  /** A test send is still being made (it runs in the background). */
  testRunning: boolean;
}

export async function fetchReportMail(): Promise<ReportMailStatus | null> {
  return getJson<ReportMailStatus>("/api/admin/report-mail");
}

export function saveReportMail(settings: { enabled: boolean; recipients: string[]; weekday: number; time: string }) {
  return sendJson<ReportMailStatus>("PUT", "/api/admin/report-mail", settings);
}

export function sendReportMailTest(to: string) {
  // Only starts the test; the result arrives later in the status.
  return sendJson<ReportMailStatus>("POST", "/api/admin/report-mail/test", { to });
}

/** "Reviews mailen": the reviews of a period/locations/stars as plain text
 * by e-mail — see server/src/reviewMail.ts. */
export function sendReviewMail(input: {
  to: string;
  start: string;
  end: string;
  locations: LocationId[];
  stars: number[];
  test: boolean;
  /** Optional text at the top of the mail. */
  message?: string;
  /** For a test: the "Naar" field, listed at the bottom as in the real mail. */
  shownTo?: string;
}) {
  return sendJson<{ count: number; sent: string[]; failed: string[] }>("POST", "/api/review-mail", input, 180_000);
}

/** "Rapport op maat" (Rapportage): made and mailed in the background. */
export interface CustomReportStatus {
  running: boolean;
  action: "preview" | "send" | null;
  result: { at: string; ok: boolean; period: string; recipients: string[]; sent: number; message: string } | null;
  /** The last preview, ready to show (see customReportPreviewUrl). */
  preview: { period: string; key: string } | null;
  previewError: string | null;
}

/** The last preview's PDF, for an <iframe> or a new tab. */
export function customReportPreviewUrl(cacheKey: string): string {
  return `${API_BASE ?? ""}/api/custom-report/preview.pdf?v=${encodeURIComponent(cacheKey)}`;
}

export function fetchCustomReportStatus(): Promise<CustomReportStatus | null> {
  return getJson<CustomReportStatus>("/api/custom-report");
}

export function startCustomReport(input: {
  action: "preview" | "send";
  to: string;
  start: string;
  end: string;
  locations: LocationId[];
  stars: number[];
}) {
  return sendJson<CustomReportStatus>("POST", "/api/custom-report", input);
}

export async function fetchAccounts(): Promise<AccountListing[] | null> {
  return getJson<AccountListing[]>("/api/admin/users");
}

export function createAccount(username: string, password: string, permissions: Permission[]) {
  return sendJson<AccountListing>("POST", "/api/admin/users", { username, password, permissions });
}

export function updateAccount(
  username: string,
  changes: { permissions?: Permission[]; password?: string },
) {
  return sendJson<AccountListing>("PATCH", `/api/admin/users/${encodeURIComponent(username)}`, changes);
}

export function deleteAccount(username: string) {
  return sendJson<{ ok: true }>("DELETE", `/api/admin/users/${encodeURIComponent(username)}`);
}

// ---- Vermeldingen — see server/src/mentionsStore.ts ----

export type MentionSource = "reddit" | "news" | "alerts";

export interface Mention {
  id: string;
  url: string;
  source: MentionSource;
  sourceName: string;
  title: string;
  firstLine: string;
  publishedAt: string | null;
  foundAt: string;
  terms: string[];
  hidden: boolean;
  hiddenBy: string | null;
}

export interface MentionTerm {
  term: string;
  exclude: string[];
  matchCase: boolean;
  alertsFeedUrl: string | null;
  /** A topic, not a name: only via its Google Alert, all words in one sentence. */
  alertsOnly: boolean;
}

export interface MentionSourceStatus {
  configured: boolean;
  lastRunAt: string | null;
  lastError: string | null;
}

export interface MentionsResponse {
  items: Mention[];
  terms: MentionTerm[];
  sources: Record<MentionSource, MentionSourceStatus>;
  lastCheckAt: string | null;
  checking: boolean;
}

export async function fetchMentions(): Promise<MentionsResponse | null> {
  if (!hasLiveBackend()) return null;
  return getJson<MentionsResponse>("/api/mentions");
}

/** "Nu zoeken" — waits for the check, which can take a little while. */
export function runMentionCheck() {
  return sendJson<{ added: number }>("POST", "/api/mentions/check", {});
}

export function setMentionHidden(id: string, hidden: boolean) {
  return sendJson<Mention>("PATCH", `/api/mentions/${encodeURIComponent(id)}`, { hidden });
}

export function saveMentionTerms(terms: MentionTerm[]) {
  return sendJson<{ terms: MentionTerm[] }>("PUT", "/api/mentions/terms", { terms });
}
