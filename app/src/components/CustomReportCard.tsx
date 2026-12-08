import { useEffect, useMemo, useRef, useState } from "react";
import { LOCATION_TAB_LABEL, VISIBLE_LOCATION_IDS } from "../config";
import {
  customReportPreviewUrl,
  fetchCustomReportStatus,
  startCustomReport,
  type CustomReportStatus,
} from "../lib/api";
import { formatRangeLabel, rangeForPreset, type DateRange } from "../lib/dateRange";
import type { LocationId } from "../types";
import { DateRangeSelector } from "./DateRangeSelector";
import styles from "./UsersPage.module.css";
import own from "./ReviewMailPage.module.css";
import card from "./CustomReportCard.module.css";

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
 * period, locations and star ratings of the user's choosing, first shown as
 * a preview (the PDF, on the page) and then mailed to the address(es) filled
 * in — the previewed report itself, unless the selection changed since. The
 * server makes both in the background; this card polls until they're done. */
export function CustomReportCard() {
  const [range, setRange] = useState<DateRange>(() => rangeForPreset("7d"));
  const [locations, setLocations] = useState<LocationId[]>(VISIBLE_LOCATION_IDS);
  const [stars, setStars] = useState<number[]>(ALL_STARS);
  const [to, setTo] = useState(readAddress);
  const [status, setStatus] = useState<CustomReportStatus | null>(null);
  const [starting, setStarting] = useState<"preview" | "send" | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Only show a result or preview for one started from this page visit.
  const startedRef = useRef(false);
  // The selection the shown preview was made for, and a counter so a new
  // preview of the same selection isn't served from the browser's cache.
  const [previewedFor, setPreviewedFor] = useState<string | null>(null);
  const [previewCount, setPreviewCount] = useState(0);
  const [lastSent, setLastSent] = useState(false);

  const running = starting !== null || (status?.running ?? false);
  const action = starting ?? status?.action ?? null;
  const selectionKey = useMemo(
    () => JSON.stringify([dayString(range.start), dayString(range.end), [...locations].sort(), [...stars].sort()]),
    [range, locations, stars],
  );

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

  async function start(kind: "preview" | "send") {
    setError(null);
    const address = to.trim();
    if (kind === "send") {
      if (!address) {
        setError("Vul een e-mailadres in.");
        return;
      }
      const previewed = previewedFor === selectionKey && status?.preview;
      if (
        !window.confirm(
          `Rapport over ${formatRangeLabel(range)} versturen naar ${address}?` +
            (previewed ? "" : "\n\nJe hebt van deze selectie nog geen voorbeeld bekeken."),
        )
      ) {
        return;
      }
      try {
        localStorage.setItem(TO_KEY, address);
      } catch {
        // Not remembered; fine.
      }
    }
    setStarting(kind);
    setLastSent(kind === "send");
    const result = await startCustomReport({
      action: kind,
      to: address,
      start: dayString(range.start),
      end: dayString(range.end),
      locations,
      stars,
    });
    setStarting(null);
    if (!result.ok) {
      setError(result.error);
      return;
    }
    startedRef.current = true;
    if (kind === "preview") {
      setPreviewedFor(selectionKey);
      setPreviewCount((n) => n + 1);
    }
    setStatus(result.data);
  }

  const noLocations = locations.length === 0;
  const noStars = stars.length === 0;
  const done = startedRef.current && !status?.running;
  const result = done && lastSent ? status?.result : null;
  const preview = done && previewedFor !== null ? status?.preview : null;
  const previewCurrent = preview && previewedFor === selectionKey;
  const previewUrl = preview ? customReportPreviewUrl(`${preview.key}|${previewCount}`) : null;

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
        </div>
        <div className={card.actions}>
          <button
            type="button"
            className={styles.secondary}
            disabled={running || noLocations || noStars}
            onClick={() => start("preview")}
          >
            {action === "preview" ? "Voorbeeld maken..." : "Voorbeeld bekijken"}
          </button>
          <button
            type="button"
            className={styles.primary}
            disabled={running || noLocations || noStars}
            onClick={() => start("send")}
          >
            {action === "send" ? "Versturen..." : "Rapport versturen"}
          </button>
        </div>
        {(noLocations || noStars) && (
          <span className={styles.help}>Kies minstens één locatie en één aantal sterren.</span>
        )}
      </div>

      {running && starting === null && (
        <div className={styles.hint} role="status">
          {action === "preview"
            ? "Het voorbeeld wordt gemaakt. Dat duurt meestal een halve tot een hele minuut."
            : "Het rapport wordt verstuurd. Is het net als voorbeeld gemaakt, dan gaat precies dat rapport de deur uit; anders wordt het eerst gemaakt (een halve tot een hele minuut)."}
        </div>
      )}
      {done && previewedFor !== null && status?.previewError && !lastSent && (
        <div className={styles.error} role="status">
          {status.previewError}
        </div>
      )}
      {preview && previewUrl && (
        <div className={card.preview}>
          <div className={card.previewHead}>
            <span className={styles.label}>Voorbeeld · {preview.period}</span>
            <a href={previewUrl} target="_blank" rel="noreferrer" className={own.link}>
              Open in nieuw tabblad
            </a>
          </div>
          {!previewCurrent && (
            <div className={styles.error} role="status">
              De selectie is gewijzigd sinds dit voorbeeld. Maak een nieuw voorbeeld, of verstuur direct: dan
              wordt het rapport opnieuw gemaakt.
            </div>
          )}
          <iframe className={card.frame} src={previewUrl} title="Voorbeeld van het rapport" />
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
