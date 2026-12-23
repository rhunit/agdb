import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { isMailConfigured, parseRecipients, sendEmail } from "./mailer.js";

// Problems that need someone's attention (Google refusing requests, reviews
// that can't be fetched, a weekly report that didn't go out) mailed to the
// address(es) in ALERT_EMAIL. One mail when a problem starts, a reminder
// once a day while it lasts, and one when it's over — never a mail per
// failed request. Without ALERT_EMAIL (or without mail set up) problems are
// only logged, as before.

const __dirname = dirname(fileURLToPath(import.meta.url));
const DATA_DIR = join(__dirname, "..", ".data");
const STATE_FILE = join(DATA_DIR, "alerts.json");

const REMIND_AFTER_MS = 24 * 60 * 60 * 1000;
const DASHBOARD_URL = process.env.DASHBOARD_URL ?? "https://dashboard.amsterdamgenetics.com";

interface AlertState {
  title: string;
  detail: string;
  since: string;
  /** When the last mail about it went out; null when none did. */
  mailedAt: string | null;
}

let state: Record<string, AlertState> | null = null;

function load(): Record<string, AlertState> {
  if (state) return state;
  state = {};
  if (existsSync(STATE_FILE)) {
    try {
      state = JSON.parse(readFileSync(STATE_FILE, "utf-8")) as Record<string, AlertState>;
    } catch {
      // Unreadable: start empty.
    }
  }
  return state;
}

function save(): void {
  try {
    if (!existsSync(DATA_DIR)) mkdirSync(DATA_DIR, { recursive: true });
    writeFileSync(STATE_FILE, JSON.stringify(state ?? {}, null, 2), "utf-8");
  } catch (err) {
    console.error("alerts: save failed:", (err as Error).message);
  }
}

function recipients(): string[] {
  try {
    return parseRecipients(process.env.ALERT_EMAIL ?? "", 10);
  } catch (err) {
    console.error("alerts: ALERT_EMAIL is not valid:", (err as Error).message);
    return [];
  }
}

async function mail(subject: string, text: string): Promise<boolean> {
  const to = recipients();
  if (to.length === 0 || !isMailConfigured()) return false;
  let sent = false;
  for (const address of to) {
    try {
      await sendEmail({ to: address, subject, text });
      sent = true;
    } catch (err) {
      console.error(`alerts: mail to ${address} failed:`, (err as Error).message);
    }
  }
  return sent;
}

function dutchTime(iso: string): string {
  return new Date(iso).toLocaleString("nl-NL", { timeZone: "Europe/Amsterdam", dateStyle: "medium", timeStyle: "short" });
}

/** Reports a problem under `key` (e.g. "places"). Mails when it's new, and
 * again after a day if it's still going on. Safe to call on every failure. */
export function raiseAlert(key: string, title: string, detail: string): void {
  const all = load();
  const now = new Date().toISOString();
  const current = all[key] ?? { title, detail, since: now, mailedAt: null };
  all[key] = { ...current, title, detail: detail.slice(0, 2000) };
  const due = !current.mailedAt || Date.now() - Date.parse(current.mailedAt) > REMIND_AFTER_MS;
  if (!due) return;
  // Marked before sending, so parallel failures don't send it twice.
  all[key].mailedAt = now;
  save();
  const reminder = current.mailedAt !== null;
  void mail(
    `${reminder ? "Nog steeds: " : "Probleem: "}${title}`,
    [
      reminder ? `Dit probleem speelt nog steeds (sinds ${dutchTime(current.since)}).` : "Het dashboard meldt een probleem.",
      "",
      title,
      "",
      detail.slice(0, 2000),
      "",
      `Dashboard: ${DASHBOARD_URL}`,
      "Je krijgt hierover een herinnering zolang het duurt (hooguit één per dag) en een mail zodra het is opgelost.",
    ].join("\n"),
  ).then((sent) => {
    if (!sent) {
      // Nobody got it: try again on the next failure rather than in a day.
      const latest = load()[key];
      if (latest && latest.mailedAt === now) {
        latest.mailedAt = current.mailedAt;
        save();
      }
    }
  });
}

/** The problem under `key` is over: mails that, if a mail about it went out. */
export function clearAlert(key: string): void {
  const all = load();
  const current = all[key];
  if (!current) return;
  delete all[key];
  save();
  if (!current.mailedAt) return;
  void mail(
    `Opgelost: ${current.title}`,
    [`Het probleem van ${dutchTime(current.since)} is voorbij:`, "", current.title, "", `Dashboard: ${DASHBOARD_URL}`].join("\n"),
  );
}
