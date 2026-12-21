import type { AllBusinessReviews, BusinessReview } from "./googleBusinessReviews.js";
import { MailError, parseRecipients, sendEmail } from "./mailer.js";
import { amsterdamDay, formatPeriod, REPORT_LOCATIONS, type ReportPeriod } from "./reportContent.js";

// "Reviews mailen": the reviews of a chosen period, locations and star
// ratings, sent as plain text in the body of the mail (no attachment). The
// selection is made here from the server's own review list, not taken from
// the browser.

export interface ReviewMailSelection {
  period: ReportPeriod;
  locations: string[];
  stars: number[];
}

/** Replies to a "Reviews mailen" mail go here rather than to rapport@. */
const REPLY_TO = process.env.REVIEW_MAIL_REPLY_TO ?? "warehouse@amsterdamgenetics.com";

/** Only this many reviews go into one mail; the rest is summed up as "… en N meer". */
const MAX_REVIEWS = 500;

const TRANSLATED =
  /^\((?:Translated by Google|Vertaald door Google)\)\s*([\s\S]*?)\s*\((?:Original|Origineel)\)\s*([\s\S]*)$/i;

function stars(n: number): string {
  return "★".repeat(n) + "☆".repeat(5 - n);
}

const DATE_TIME_FORMAT = new Intl.DateTimeFormat("nl-NL", {
  timeZone: "Europe/Amsterdam",
  day: "numeric",
  month: "short",
  year: "numeric",
  hour: "2-digit",
  minute: "2-digit",
});

function dutchDateTime(iso: string): string {
  return DATE_TIME_FORMAT.format(new Date(iso));
}

function reviewLines(r: BusinessReview): string[] {
  const out = [`${stars(r.rating)}  ${r.reviewer}${r.createTime ? ` · ${dutchDateTime(r.createTime)}` : ""}`];
  const text = r.text.trim();
  const m = text.match(TRANSLATED);
  if (!text) out.push("(geen tekst, alleen sterren)");
  else if (m) {
    out.push(m[2].trim());
    if (m[1].trim()) out.push(`(Vertaling door Google: ${m[1].trim()})`);
  } else out.push(text);
  if (r.responded && r.replyText) out.push(`Jullie antwoord: ${r.replyText.trim()}`);
  return out;
}

export function validateSelection(input: unknown, available: string[]): ReviewMailSelection {
  const raw = (input ?? {}) as { start?: unknown; end?: unknown; locations?: unknown; stars?: unknown };
  const day = /^\d{4}-\d{2}-\d{2}$/;
  if (typeof raw.start !== "string" || typeof raw.end !== "string" || !day.test(raw.start) || !day.test(raw.end) || raw.start > raw.end) {
    throw new MailError("Kies een geldig tijdvak.");
  }
  const locations = Array.isArray(raw.locations) ? raw.locations.filter((l): l is string => typeof l === "string" && available.includes(l)) : [];
  const starList = Array.isArray(raw.stars) ? [...new Set(raw.stars.filter((s): s is number => [1, 2, 3, 4, 5].includes(s as number)))] : [];
  if (locations.length === 0) throw new MailError("Kies minstens één locatie.");
  if (starList.length === 0) throw new MailError("Kies minstens één aantal sterren.");
  return { period: { start: raw.start, end: raw.end }, locations, stars: starList.sort((a, b) => b - a) };
}

/** The user's own text at the top of the mail: trimmed, at most this long. */
const MAX_MESSAGE = 2000;

export function cleanMessage(input: unknown): string {
  if (typeof input !== "string") return "";
  const text = input.replace(/\r\n?/g, "\n").trim();
  if (text.length > MAX_MESSAGE) throw new MailError(`Het bericht is te lang (maximaal ${MAX_MESSAGE} tekens).`);
  return text;
}

export function buildReviewMail(
  selection: ReviewMailSelection,
  all: AllBusinessReviews,
  test: boolean,
  /** Optional text of the sender's own, placed above the reviews. */
  message = "",
  /** Everyone the mail goes to: with two or more, listed at the bottom
   * (small, in the HTML version) so each manager sees who else got it. */
  shownRecipients: string[] = [],
) {
  const { period, locations, stars: starList } = selection;
  const inRange = (r: BusinessReview) => {
    if (!r.createTime) return false;
    const day = amsterdamDay(new Date(r.createTime));
    return day >= period.start && day <= period.end;
  };
  const groups = REPORT_LOCATIONS.filter((l) => locations.includes(l.id)).map((l) => ({
    name: l.name,
    reviews: (all.reviews[l.id as keyof typeof all.reviews] ?? [])
      .filter((r) => inRange(r) && starList.includes(r.rating))
      .sort((a, b) => ((a.createTime ?? "") < (b.createTime ?? "") ? 1 : -1)),
  }));
  const count = groups.reduce((n, g) => n + g.reviews.length, 0);
  const periodLabel = formatPeriod(period);
  const starLabel = starList.length === 5 ? "alle sterren" : starList.map((s) => `${s}★`).join(", ");

  const lines = [
    ...(message ? [message, "", "————————————————————", ""] : []),
    `Reviews · ${periodLabel}`,
    `Locaties: ${groups.map((g) => g.name).join(", ")}`,
    `Sterren: ${starLabel}`,
    `Aantal: ${count} review${count === 1 ? "" : "s"}`,
    "",
  ];
  let left = MAX_REVIEWS;
  for (const g of groups) {
    lines.push(`— ${g.name} (${g.reviews.length}) —`, "");
    if (g.reviews.length === 0) {
      lines.push("Geen reviews in deze selectie.", "");
      continue;
    }
    for (const r of g.reviews) {
      if (left <= 0) break;
      lines.push(...reviewLines(r), "");
      left--;
    }
  }
  if (count > MAX_REVIEWS) {
    lines.push(`… en nog ${count - MAX_REVIEWS} review(s). Kies een kleiner tijdvak voor de volledige lijst.`, "");
  }
  lines.push("—", "Verstuurd vanuit het Amsterdam Genetics dashboard.");
  const recipientsLine = shownRecipients.length > 1 ? `Deze mail is verstuurd naar: ${shownRecipients.join(", ")}` : "";
  const body = lines.join("\n");

  return {
    subject: `${test ? "[Test] " : ""}Reviews ${periodLabel} · ${starLabel}`,
    text: recipientsLine ? `${body}\n\n${recipientsLine}` : body,
    // The same text, with the list of recipients in small print below it.
    html:
      `<!doctype html><html lang="nl"><head><meta charset="utf-8"></head>` +
      `<body style="margin:0;padding:16px;background:#ffffff;color:#111111;">` +
      `<div style="white-space:pre-wrap;font-family:Arial,Helvetica,sans-serif;font-size:14px;line-height:1.5;">${escapeHtml(body)}</div>` +
      (recipientsLine
        ? `<p style="margin:20px 0 0;font-family:Arial,Helvetica,sans-serif;font-size:11px;line-height:1.4;color:#777777;">${escapeHtml(recipientsLine)}</p>`
        : "") +
      `</body></html>`,
    count,
  };
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

/** The addresses to list in a test mail: what's in the "Naar" field, so the
 * test shows the real mail's list. Anything unusable there just isn't shown. */
function shownForTest(input: unknown): string[] {
  try {
    return parseRecipients(input, 10);
  } catch {
    return [];
  }
}

/** Mails the selection to each recipient (one mail each). */
export async function sendReviewMail(
  to: unknown,
  selection: ReviewMailSelection,
  all: AllBusinessReviews,
  test: boolean,
  message = "",
  /** For a test: the "Naar" field, listed at the bottom as in the real mail. */
  shownTo: unknown = undefined,
): Promise<{ count: number; sent: string[]; failed: string[] }> {
  const recipients = parseRecipients(to, 10);
  if (recipients.length === 0) throw new MailError("Vul een e-mailadres in.");
  const mail = buildReviewMail(selection, all, test, message, test ? shownForTest(shownTo) : recipients);
  const sent: string[] = [];
  const failed: string[] = [];
  for (const r of recipients) {
    try {
      await sendEmail({ to: r, subject: mail.subject, text: mail.text, html: mail.html, replyTo: REPLY_TO });
      sent.push(r);
    } catch (err) {
      failed.push(`${r}: ${(err as Error).message}`);
    }
  }
  console.log(`review mail${test ? " (test)" : ""}: ${mail.count} reviews to ${sent.length}/${recipients.length} — ${failed.join("; ")}`);
  return { count: mail.count, sent, failed };
}
