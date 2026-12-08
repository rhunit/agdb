import { useEffect, useRef, useState } from "react";
import { LOCATION_TAB_LABEL, VISIBLE_LOCATION_IDS } from "../config";
import { fetchCustomReportStatus, startCustomReport, type CustomReportStatus } from "../lib/api";
import { formatRangeLabel, rangeForPreset, type DateRange } from "../lib/dateRange";
import type { LocationId } from "../types";
import { DateRangeSelector } from "./DateRangeSelector";
import styles from "./UsersPage.module.css";
import own from "./ReviewMailPage.module.css";

const ALL_STARS = [5, 4, 3, 2, 1];
const TO_KEY = "agdb.customReport.to";
const POLL_MS = 4000;

function dayString(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function readAddress(): string {
  try {
    return localStorage.getItem(TO_KEY) ?? "";
  } catch {
    return "";
  }
}

function toggle<T>(list: T[], value: T, on: boolean): T[] {
  return on ? [...new Set([...list, value])] : list.filter((v) => v !== value);
}

/** "Rapport op maat": the weekly report (same layout, AI texts, PDF) over a
 * period, locations and star ratings of the user's choosing, mailed to the
 * address(es) filled in. The server makes it in the background; this card
 * polls until the result is in. */
export function CustomReportCard() {
  const [range, setRange] = useState<DateRange>(() => rangeForPreset("7d"));
  const [locations, setLocations] = useState<LocationId[]>(VISIBLE_LOCATION_IDS);
  const [stars, setStars] = useState<number[]>(ALL_STARS);
  const [to, setTo] = useState(readAddress);
  const [status, setStatus] = useState<CustomReportStatus | null>(null);
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Only show a result for a report started from this page visit.
  const startedRef = useRef(false);

  const running = starting || (status?.running ?? false);

  useEffect(() => {
    fetchCustomReportStatus().then((s) => {
      if (s?.running) {
        startedRef.current = true;
        setStatus(s);
      }
    });
  }, []);

  useEffect(() => {
    if (!status?.running) return;
    const timer = window.setInterval(async () => {
      const next = await fetchCustomReportStatus();
      if (next) setStatus(next);
    }, POLL_MS);
    return () => window.clearInterval(timer);
  }, [status?.running]);

  async function send() {
    setError(null);
    const address = to.trim();
    if (!address) {
      setError("Vul een e-mailadres in.");
      return;
    }
    if (!window.confirm(`Rapport over ${formatRangeLabel(range)} versturen naar ${address}?`)) return;
    try {
      localStorage.setItem(TO_KEY, address);
    } catch {
      // Not remembered; fine.
    }
    setStarting(true);
    const result = await startCustomReport({
      to: address,
      start: dayString(range.start),
      end: dayString(range.end),
      locations,
      stars,
    });
    setStarting(false);
    if (!result.ok) {
      setError(result.error);
      return;
    }
    startedRef.current = true;
    setStatus(result.data);
  }

  const noLocations = locations.length === 0;
  const noStars = stars.length === 0;
  const result = startedRef.current && !status?.running ? status?.result : null;

  return (
    <div className={styles.card} data-print-hide>
      <div className={styles.cardTitle}>Rapport op maat mailen</div>
      <div className={styles.help}>
        Stel zelf een rapport samen: kies een tijdvak, locaties en sterren. Het rapport wordt opgebouwd zoals het
        weekrapport (overzicht, teksten per locatie en categorieën) en als e-mail met PDF verstuurd vanaf
        rapport@amsterdamgenetics.com. De maandstand van de review bonus zit alleen in het wekelijkse rapport.
      </div>

      <div className={styles.field}>
        <span className={styles.label}>Tijdvak</span>
        <div>
          <DateRangeSelector value={range} onChange={setRange} />
        </div>
      </div>

      <fieldset className={own.group}>
        <legend className={styles.label}>Locaties</legend>
        <div className={own.checks}>
          {VISIBLE_LOCATION_IDS.map((id) => (
            <label key={id} className={styles.check}>
              <input
                type="checkbox"
                checked={locations.includes(id)}
                onChange={(e) => setLocations((prev) => toggle(prev, id, e.target.checked))}
              />
              <span>{LOCATION_TAB_LABEL[id]}</span>
            </label>
          ))}
        </div>
        <div className={own.quick}>
          <button type="button" className={own.link} onClick={() => setLocations(VISIBLE_LOCATION_IDS)}>
            Alle locaties
          </button>
          <button type="button" className={own.link} onClick={() => setLocations([])}>
            Geen
          </button>
        </div>
      </fieldset>

      <fieldset className={own.group}>
        <legend className={styles.label}>Sterren</legend>
        <div className={own.checks}>
          {ALL_STARS.map((n) => (
            <label key={n} className={styles.check}>
              <input
                type="checkbox"
                checked={stars.includes(n)}
                onChange={(e) => setStars((prev) => toggle(prev, n, e.target.checked))}
              />
              <span>
                {n} {n === 1 ? "ster" : "sterren"}
              </span>
            </label>
          ))}
        </div>
        <div className={own.quick}>
          <button type="button" className={own.link} onClick={() => setStars(ALL_STARS)}>
            Alle sterren
          </button>
          <button type="button" className={own.link} onClick={() => setStars([5])}>
            Alleen 5★
          </button>
        </div>
        <span className={styles.help}>Weggelaten sterren tellen nergens in het rapport mee.</span>
      </fieldset>

      <div className={styles.field}>
        <label className={styles.label} htmlFor="custom-report-to">
          Naar
        </label>
        <div className={styles.passwordRow}>
          <input
            id="custom-report-to"
            type="text"
            inputMode="email"
            className={styles.input}
            value={to}
            placeholder="naam@voorbeeld.nl (meerdere: scheiden met een komma)"
            onChange={(e) => setTo(e.target.value)}
          />
          <button
            type="button"
            className={styles.primary}
            disabled={running || noLocations || noStars}
            onClick={send}
          >
            {running ? "Rapport maken..." : "Rapport versturen"}
          </button>
        </div>
        {(noLocations || noStars) && (
          <span className={styles.help}>Kies minstens één locatie en één aantal sterren.</span>
        )}
      </div>

      {running && !starting && (
        <div className={styles.hint} role="status">
          Het rapport wordt gemaakt en verstuurd. Dat duurt meestal een halve tot een hele minuut; je kunt
          ondertussen gewoon verder.
        </div>
      )}
      {error && (
        <div className={styles.error} role="status">
          {error}
        </div>
      )}
      {result && (
        <div className={result.ok ? styles.hint : styles.error} role="status">
          {result.ok
            ? `Rapport over ${result.period} verstuurd naar ${result.recipients.join(", ")}.`
            : `Niet verstuurd: ${result.message}`}
        </div>
      )}
    </div>
  );
}
