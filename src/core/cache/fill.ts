import type { Database } from "better-sqlite3";
import type { Timeframe } from "../types.js";
import { isSubMinuteTimeframe } from "../constants.js";
import type { SessionDay, SessionTemplate } from "../sessions/types.js";
import { sessionDayRange, sessionDaysOverlapping } from "../sessions/session-day.js";
import { tradingHoursFields } from "../sessions/nt8-hours.js";
import { loadCalendar, type SessionCalendar } from "../sessions/calendar.js";
import { getInstrumentConfig, REGISTRY } from "../sessions/registry.js";
import {
  mayNeedDailyBar,
  mismatchIsEmpty,
  validateSessionDay,
  type ValidationResult,
} from "./validator.js";
import { expectedRawGrid, purgeOffGridRawRows } from "./purge.js";
import { answeredWhole, CLOSE_SETTLE_SECS } from "./day-records.js";
import { frontContractFor, servesMixedContracts, soleAttestedContract } from "./contracts.js";
import { UNATTESTED_CONTRACT } from "../../db/schema.js";
import { recomputeDerivedForSessionDay } from "./derived.js";
import { isImportedSource, isSimulatedFeed } from "../../bridge/data-source.js";

// Classification of a single session-day's cache state at a given raw TF.
//   complete    — bars match expected geometry, nothing to do
//   empty       — zero bars cached
//   partial     — some bars cached but structurally incomplete; refetch
//                 the whole day and overwrite (avoids mid-day join logic)
//   in_progress — session hasn't closed yet (endUnix > nowUnix); always
//                 refetched so the user's view of "today" stays fresh
export type SessionDayClass =
  | "complete"
  | "empty"
  | "partial"
  | "in_progress";

export interface DayClassification {
  day: SessionDay;
  class: SessionDayClass;
  /** Absent for an imported day. */
  validation?: ValidationResult;
}

/**
 * The `source` of a closed session-day's rows, or null if empty.
 *
 * One row is enough: a session-day has exactly one writer (fill path or
 * importer, never both), so provenance can't be mixed within it. Indexed seek
 * via the (symbol, timeframe, timestamp) primary key, not a scan.
 */
function sessionDaySource(
  db: Database,
  symbol: string,
  day: SessionDay,
  timeframe: Timeframe,
): string | null {
  const row = db
    .prepare(
      `SELECT source FROM candles
        WHERE symbol = ? AND timeframe = ? AND timestamp > ? AND timestamp <= ?
        ORDER BY timestamp LIMIT 1`,
    )
    .get(symbol, timeframe, day.startUnix, day.endUnix) as
    | { source: string | null }
    | undefined;
  return row?.source ?? null;
}

export function assessSessionDay(
  db: Database,
  symbol: string,
  day: SessionDay,
  rawTimeframe: Timeframe,
  nowUnix: number,
): DayClassification {
  // Imported days are immutable (see isImportedSource) — report complete
  // before validation runs, so nothing refetches and overwrites them.
  // In-progress days fall through: the live stream owns "today", not an import.
  if (
    day.endUnix <= nowUnix &&
    isImportedSource(sessionDaySource(db, symbol, day, rawTimeframe))
  ) {
    return { day, class: "complete" };
  }
  const validation = validateSessionDay(db, symbol, day, rawTimeframe, nowUnix);
  let cls: SessionDayClass;
  if (validation.status === "skipped") cls = "in_progress";
  else if (validation.status === "ok") {
    // Two contracts served: "partial" so a re-fetch assigns the day's front.
    cls = servesMixedContracts(db, symbol, rawTimeframe, day) ? "partial" : "complete";
  } else cls = mismatchIsEmpty(validation) ? "empty" : "partial";
  return { day, class: cls, validation };
}

export function classifySessionDay(
  db: Database,
  symbol: string,
  day: SessionDay,
  rawTimeframe: Timeframe,
  nowUnix: number,
): SessionDayClass {
  return assessSessionDay(db, symbol, day, rawTimeframe, nowUnix).class;
}

export interface FetchWindow {
  startUnix: number;
  endUnix: number;
  days: SessionDay[]; // session-days this window must fill, in order
  labels: string[]; // their labels, in order
}

// Session-days per request when batching daily bars. Bounded so one request
// still fits the bridge timeout when NT8 has to download history first;
// ~6 months of sessions per round-trip.
export const DAILY_FETCH_BATCH_DAYS = 120;

/**
 * One fetch window per non-complete session-day — deliberately NOT
 * merged. A fresh month becomes ~22 small, sub-timeout,
 * independently-healable requests instead of one mega-request that blows
 * the bridge timeout when NT8 must first download history from the
 * provider; one slow or failed day no longer poisons the whole range.
 *
 * Non-session calendar days (Saturdays, etc.) are already absent from
 * the input list because `sessionDaysOverlapping` only yields valid
 * session-days.
 *
 * Daily is the one exception: a session-day holds a SINGLE 1d bar, so
 * per-day windows would mean one round-trip per bar — 200 requests to
 * backfill 200 bars. Those days are batched into spans of
 * DAILY_FETCH_BATCH_DAYS instead. A span may cover already-complete days in
 * the middle; re-fetching them is one redundant bar each and ingest converges
 * them to the same row.
 */
export function planFetchWindows(
  classifications: DayClassification[],
  timeframe?: Timeframe,
): FetchWindow[] {
  const pending = classifications.filter((c) => c.class !== "complete").map((c) => c.day);

  if (timeframe === "1d") {
    const windows: FetchWindow[] = [];
    for (let i = 0; i < pending.length; i += DAILY_FETCH_BATCH_DAYS) {
      const batch = pending.slice(i, i + DAILY_FETCH_BATCH_DAYS);
      windows.push({
        startUnix: batch[0].startUnix,
        endUnix: batch[batch.length - 1].endUnix,
        days: batch,
        labels: batch.map((d) => d.label),
      });
    }
    return windows;
  }

  return pending.map((day) => ({
    startUnix: day.startUnix,
    endUnix: day.endUnix,
    days: [day],
    labels: [day.label],
  }));
}

// Candle fetches get a wider timeout than the 10s bridge default: a cold
// window can force NT8 to download history from the data provider first.
// Even a fetch that outlives this timeout is not wasted — the late
// candles_response is ingested by the global handler in bridge/ingest.ts.
export const CANDLE_FETCH_TIMEOUT_MS = 30_000;

// Sub-minute TFs need far longer — up to ~82,800 buckets/day at 1s to load
// and serialize; a spurious timeout here strands the day "cold" forever.
export const DENSE_TF_FETCH_TIMEOUT_MS = 180_000;

/** Per-TF request timeout for one fetch window. */
export function candleFetchTimeoutMs(tf: Timeframe): number {
  return isSubMinuteTimeframe(tf) ? DENSE_TF_FETCH_TIMEOUT_MS : CANDLE_FETCH_TIMEOUT_MS;
}

/** Append the candle-specific "downloading history" hint to a timed-out message.
 *  Lives here, not in the bridge core, so an order submit is never told NT8 is
 *  downloading history. */
export function withCandleTimeoutHint(message: string): string {
  return /timed out/i.test(message)
    ? `${message} — NT8 may still be downloading history; it will heal on the next query.`
    : message;
}

export interface EnsureCachedDeps {
  isConnected: () => boolean;
  request: (
    type: string,
    payload: Record<string, unknown>,
    timeoutMs?: number,
  ) => Promise<unknown>;
}

export interface EnsureCachedResult {
  classifications: DayClassification[];
  windowsFetched: number;
  windowsFailed: number;
  fetchedDays: string[];
  errors: Array<{ window: string; message: string }>;
  // True iff at least one fetch was skipped because the bridge was
  // disconnected. Callers use this to surface the canonical "start
  // NT8 with the McpBridge addon" guidance in the response warning.
  bridgeDisconnected: boolean;
  // True iff a fetch this call was served by (and rejected for) the Simulated
  // Data Feed, so nothing was cached. get_candles surfaces it as a warning.
  simFeedRejected: boolean;
  // True when 1d bars were asked for, which can rewrite days as any fetch can.
  dailyRequested: boolean;
  refusedWindows?: number;
}

/** Best-effort. `through` widens the request so it also covers the rest of a batch. */
export async function fetchMissingDailyBars(
  db: Database,
  symbol: string,
  days: SessionDay[],
  timeframe: Timeframe,
  template: SessionTemplate,
  request: EnsureCachedDeps["request"],
  nowUnix: number,
  through?: number,
): Promise<void> {
  // An imported day is never re-judged, so it is never waiting on a daily bar.
  const waiting = days.filter(
    (day) =>
      !isImportedSource(sessionDaySource(db, symbol, day, timeframe)) &&
      validateSessionDay(db, symbol, day, timeframe, nowUnix).needsDailyBar,
  );
  await requestDailyBars(symbol, waiting, template, request, through);
}

/**
 * Asks for the 1d bar of each settled day NT8 has not answered for whole.
 * Best-effort; true when a request went out.
 */
export async function fetchUnrecordedDailyBars(
  db: Database,
  symbol: string,
  days: SessionDay[],
  timeframe: Timeframe,
  template: SessionTemplate,
  request: EnsureCachedDeps["request"],
  nowUnix: number,
  through?: number,
): Promise<boolean> {
  const waiting = days.filter(
    (day) =>
      day.endUnix + CLOSE_SETTLE_SECS <= nowUnix &&
      !answeredWhole(db, symbol, "1d", day) &&
      !isImportedSource(sessionDaySource(db, symbol, day, timeframe)),
  );
  await requestDailyBars(symbol, waiting, template, request, through);
  return waiting.length > 0;
}

async function requestDailyBars(
  symbol: string,
  days: SessionDay[],
  template: SessionTemplate,
  request: EnsureCachedDeps["request"],
  through?: number,
): Promise<void> {
  const windows = planFetchWindows(
    days.map((day) => ({ day, class: "empty" as const })),
    "1d",
  );
  for (const window of windows) {
    try {
      await request(
        "request_candles",
        {
          symbol,
          timeframe: "1d",
          from: window.startUnix,
          to: Math.max(window.endUnix, through ?? window.endUnix),
          ...tradingHoursFields(template),
        },
        candleFetchTimeoutMs("1d"),
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(
        `[fill] daily bar for ${symbol} ${window.labels[0]} → ${window.labels[window.labels.length - 1]} not fetched: ${msg}`,
      );
    }
  }
}

/**
 * Validate → plan → fetch orchestrator for the raw timeframe that backs
 * a `get_candles` request. Called BEFORE the terminal SELECT so the
 * cache reflects every requested session-day at the raw TF. Persistence
 * itself lives in the global candles_response handler (bridge/ingest.ts);
 * this loop only tracks which windows succeeded or failed.
 *
 * Day-aligned fetches: regardless of the user's intra-day window, the
 * fetch always covers `(sessionDay.startUnix, sessionDay.endUnix]` for
 * each session-day in a window. On re-ingest, CLOSED days converge to the
 * fresh fetch (guarded delete-then-insert in ingest's day-refill mode);
 * in-progress days merge via INSERT OR REPLACE.
 *
 * In-progress days are always refetched. The live bar_close ingest is
 * best-effort; refetching today on every query keeps the view fresh
 * without depending on stream reliability.
 *
 * A connected plan over `maxWindows` is refused whole, setting refusedWindows.
 */
export async function ensureCached(
  db: Database,
  symbol: string,
  startTs: number,
  endTs: number,
  rawTimeframe: Timeframe,
  template: SessionTemplate,
  deps: EnsureCachedDeps,
  nowUnix: number,
  calendar?: SessionCalendar,
  maxWindows?: number,
): Promise<EnsureCachedResult> {
  // Calendar-aware enumeration: closed days don't exist; timed early-close
  // days carry adjusted geometry so they can classify complete.
  const days = sessionDaysOverlapping(startTs, endTs, template, calendar);
  // A cached day waiting only on its daily bar is settled by that bar, not a refetch.
  const wantsDailyBar = mayNeedDailyBar(symbol, rawTimeframe);
  if (wantsDailyBar && deps.isConnected()) {
    await fetchMissingDailyBars(db, symbol, days, rawTimeframe, template, deps.request, nowUnix);
  }
  const classifications = days.map((day) =>
    assessSessionDay(db, symbol, day, rawTimeframe, nowUnix),
  );
  const windows = planFetchWindows(classifications, rawTimeframe);

  const result: EnsureCachedResult = {
    classifications,
    windowsFetched: 0,
    windowsFailed: 0,
    fetchedDays: [],
    errors: [],
    bridgeDisconnected: false,
    simFeedRejected: false,
    dailyRequested: false,
  };

  if (windows.length > 0 && !deps.isConnected()) {
    result.bridgeDisconnected = true;
    for (const w of windows) {
      result.windowsFailed++;
      result.errors.push({
        window: w.labels.join(","),
        message: "NinjaTrader not connected",
      });
    }
    return result;
  }

  if (maxWindows !== undefined && windows.length > maxWindows) {
    result.refusedWindows = windows.length;
    return result;
  }

  if (rawTimeframe !== "1d" && deps.isConnected()) {
    result.dailyRequested = await fetchUnrecordedDailyBars(
      db, symbol, days, rawTimeframe, template, deps.request, nowUnix,
    );
  }
  if (windows.length === 0) return result;

  const fetchedWindows: FetchWindow[] = [];
  for (const window of windows) {
    // A window can complete between planning and its turn (a batched daily
    // span, an overlapping fill). Only skip when EVERY day in it is complete.
    if (
      window.days.every(
        (day) => classifySessionDay(db, symbol, day, rawTimeframe, nowUnix) === "complete",
      )
    ) {
      result.windowsFetched++;
      result.fetchedDays.push(...window.labels);
      continue;
    }

    try {
      // Pure success/fail signal — ingest is owned by the candles_response
      // handler (bridge/ingest.ts), which runs before this await resumes.
      // A timed-out request still heals late through that same handler.
      const resp = await deps.request(
        "request_candles",
        {
          symbol,
          timeframe: rawTimeframe,
          from: window.startUnix,
          to: window.endUnix,
          ...tradingHoursFields(template),
        },
        candleFetchTimeoutMs(rawTimeframe),
      );
      // Sim feed → ingest already rejected the bars, so the day didn't fill.
      // Flag it and skip, counting the window neither fetched nor failed.
      const ds = (resp as { dataSource?: unknown } | undefined)?.dataSource;
      if (isSimulatedFeed(typeof ds === "string" ? ds : undefined)) {
        result.simFeedRejected = true;
        continue;
      }
      result.windowsFetched++;
      result.fetchedDays.push(...window.labels);
      fetchedWindows.push(window);
    } catch (err) {
      result.windowsFailed++;
      const msg = err instanceof Error ? err.message : String(err);
      result.errors.push({ window: window.labels.join(","), message: withCandleTimeoutHint(msg) });
    }
  }

  // Reconcile here rather than in ingest: only this side knows which window
  // was fetched, so a zero-bar response's leftovers converge to honest-empty
  // instead of refetch-looping.
  for (const window of fetchedWindows) {
    for (const day of window.days) {
      // Close time unknown, so the day's true grid is too: purging against
      // template geometry could delete genuine bars.
      const calEntry = calendar?.get(day.label);
      if (calEntry?.kind === "modified" && !calEntry.closeTime) {
        continue;
      }
      const grid = expectedRawGrid(day, rawTimeframe, template, calendar);
      // Only the served contract's rows are graded against the grid.
      const purgeContract =
        frontContractFor(db, symbol, day.label)?.contract ??
        soleAttestedContract(db, symbol, rawTimeframe, day) ??
        UNATTESTED_CONTRACT;
      const purged = purgeOffGridRawRows(
        db, symbol, rawTimeframe, day, grid, nowUnix, purgeContract,
      );
      if (purged > 0) {
        console.error(
          `[fill] post-fetch reconcile ${symbol} ${rawTimeframe} ${day.label}: removed ${purged} off-grid row(s)`,
        );
        // Without re-deriving, the day would serve derived OHLCV aggregated
        // from the rows just deleted — at canonical stamps that pass every
        // validator.
        if (rawTimeframe === "15m") {
          const config = getInstrumentConfig(symbol);
          const cal = calendar ?? loadCalendar(db, template.name);
          db.transaction(() => {
            recomputeDerivedForSessionDay(db, symbol, day, config, cal, nowUnix);
          })();
        }
      }
    }
  }

  if (wantsDailyBar) {
    await fetchMissingDailyBars(
      db,
      symbol,
      fetchedWindows.flatMap((w) => w.days),
      rawTimeframe,
      template,
      deps.request,
      nowUnix,
    );
  }

  return result;
}

// A changed close moves the day's bounds for every symbol on the template, and
// their derived rows were stamped against the bounds it had before.
export function rederiveSessionDay(
  db: Database,
  template: SessionTemplate,
  label: string,
  nowUnix: number,
): void {
  const calendar = loadCalendar(db, template.name);
  const day: SessionDay = { label, ...sessionDayRange(label, template, calendar) };
  const has15m = db.prepare(
    `SELECT 1 FROM candles
      WHERE symbol = ? AND timeframe = '15m' AND timestamp > ? AND timestamp <= ? LIMIT 1`,
  );
  db.transaction(() => {
    for (const [symbol, config] of Object.entries(REGISTRY)) {
      if (config.session.name !== template.name) continue;
      if (has15m.get(symbol, day.startUnix, day.endUnix) === undefined) continue;
      recomputeDerivedForSessionDay(db, symbol, day, config, calendar, nowUnix);
    }
  })();
}
