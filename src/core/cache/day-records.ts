import type { Database } from "better-sqlite3";
import type { SessionDay } from "../sessions/types.js";
import type { Timeframe } from "../types.js";
import { getInstrumentConfig } from "../sessions/registry.js";
import { loadCalendar } from "../sessions/calendar.js";
import { sessionDaysOverlapping } from "../sessions/session-day.js";
import { frontContractFor } from "./contracts.js";
import { SECONDS_PER_TIMEFRAME } from "../constants.js";
import { UNATTESTED_CONTRACT } from "../../db/schema.js";

// The provider's last bars of a session can land a little after its close.
export const CLOSE_SETTLE_SECS = 300;

// The one basis whose prices compare across fetches: back-adjusted prices shift at every roll.
export const AS_TRADED = "as_traded";

export interface DayFacts {
  bars: number;
  volume: number;
  high: number | null;
  low: number | null;
  firstTs: number | null;
  lastTs: number | null;
  /** Longest stretch of the session with no bar; the whole session when it holds none. */
  gapSecs: number;
  /** The stamp that stretch starts after: a bar's, or the session open. */
  gapFrom: number;
  /** Stamps off the session's close-stamp grid. */
  offGrid: number[];
  /** The price basis every bar carries; null when unknown or mixed. */
  priceBasis: string | null;
}

export function measureSessionDay(
  db: Database,
  symbol: string,
  timeframe: Timeframe,
  day: SessionDay,
): DayFacts {
  const period =
    timeframe === "1d" ? day.endUnix - day.startUnix : SECONDS_PER_TIMEFRAME[timeframe];
  const rows = db
    .prepare(
      `SELECT timestamp, high, low, volume, price_basis FROM candles
        WHERE symbol = ? AND timeframe = ? AND timestamp > ? AND timestamp <= ?
        ORDER BY timestamp ASC`,
    )
    .raw()
    .iterate(symbol, timeframe, day.startUnix, day.endUnix) as IterableIterator<
    [number, number, number, number, string | null]
  >;

  const facts: DayFacts = {
    bars: 0,
    volume: 0,
    high: null,
    low: null,
    firstTs: null,
    lastTs: null,
    gapSecs: 0,
    gapFrom: day.startUnix,
    offGrid: [],
    priceBasis: null,
  };
  let prev = day.startUnix;
  for (const [ts, high, low, volume, basis] of rows) {
    if (facts.bars === 0) facts.priceBasis = basis;
    else if (basis !== facts.priceBasis) facts.priceBasis = null;
    if (ts !== day.endUnix && (timeframe === "1d" || (ts - day.startUnix) % period !== 0)) {
      facts.offGrid.push(ts);
    }
    if (ts - prev - period > facts.gapSecs) {
      facts.gapSecs = ts - prev - period;
      facts.gapFrom = prev;
    }
    facts.bars++;
    facts.volume += volume;
    if (facts.high === null || high > facts.high) facts.high = high;
    if (facts.low === null || low < facts.low) facts.low = low;
    if (facts.firstTs === null) facts.firstTs = ts;
    facts.lastTs = ts;
    prev = ts;
  }
  // The last bucket ends at the close, so nothing is taken off the tail.
  if (day.endUnix - prev > facts.gapSecs) {
    facts.gapSecs = day.endUnix - prev;
    facts.gapFrom = prev;
  }
  return facts;
}

export interface AnsweredRequest {
  symbol: string;
  timeframe: Timeframe;
  from: number;
  to: number;
  answeredAt: number;
  dataSource?: string;
}

/**
 * Records each session-day the answered request covered whole and that had
 * closed, with the settle margin, when the answer came. Call after ingest:
 * the row measures what the cache serves. Returns the days recorded.
 */
export function recordAnsweredDays(db: Database, answered: AnsweredRequest): string[] {
  const { symbol, timeframe, from, to, answeredAt } = answered;
  const config = getInstrumentConfig(symbol);
  const calendar = loadCalendar(db, config.session.name);
  const days = sessionDaysOverlapping(from, to, config.session, calendar).filter(
    (day) =>
      from <= day.startUnix &&
      to >= day.endUnix &&
      answeredAt >= day.endUnix + CLOSE_SETTLE_SECS,
  );
  if (days.length === 0) return [];

  const upsert = db.prepare(
    `INSERT OR REPLACE INTO day_records
       (symbol, timeframe, session_day, answered_at, request_from, request_to, contract,
        data_source, day_start, day_end, bars, volume, high, low, first_ts, last_ts,
        gap_secs, gap_from)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  db.transaction(() => {
    for (const day of days) {
      const f = measureSessionDay(db, symbol, timeframe, day);
      upsert.run(
        symbol, timeframe, day.label, answeredAt, from, to,
        frontContractFor(db, symbol, day.label)?.contract ?? UNATTESTED_CONTRACT,
        answered.dataSource ?? null, day.startUnix, day.endUnix,
        f.bars, f.volume, f.high, f.low, f.firstTs, f.lastTs, f.gapSecs, f.gapFrom,
      );
    }
  })();
  return days.map((day) => day.label);
}

/**
 * True when NT8 has answered for the whole of `day` as it is bounded now,
 * after it closed, and the day's front contract has not moved since.
 */
export function answeredWhole(
  db: Database,
  symbol: string,
  timeframe: Timeframe,
  day: SessionDay,
): boolean {
  const row = db
    .prepare(
      `SELECT answered_at AS answeredAt, request_from AS requestFrom,
              request_to AS requestTo, day_start AS dayStart, day_end AS dayEnd, contract
         FROM day_records WHERE symbol = ? AND timeframe = ? AND session_day = ?`,
    )
    .get(symbol, timeframe, day.label) as
    | {
        answeredAt: number | null;
        requestFrom: number | null;
        requestTo: number | null;
        dayStart: number;
        dayEnd: number;
        contract: string;
      }
    | undefined;
  if (!row || row.answeredAt === null || row.requestFrom === null || row.requestTo === null) {
    return false;
  }
  return (
    row.requestFrom <= day.startUnix &&
    row.requestTo >= day.endUnix &&
    row.answeredAt >= day.endUnix + CLOSE_SETTLE_SECS &&
    // A 1d bar is one whole session: an answer for other bounds is another session's bar
    // (another open), or left the bar outside the day (another close).
    (timeframe !== "1d" || (row.dayStart === day.startUnix && row.dayEnd === day.endUnix)) &&
    row.contract === (frontContractFor(db, symbol, day.label)?.contract ?? UNATTESTED_CONTRACT)
  );
}

/**
 * When this cache began recording NT8's answers. A day that closed before it
 * was cached without one; any later day can have been captured mid-session.
 */
export function recordsBeganAt(db: Database): number {
  const row = db
    .prepare(`SELECT applied_at AS at FROM schema_migrations WHERE name = 'day_records_started'`)
    .get() as { at: number } | undefined;
  return row?.at ?? 0;
}

export interface DailyBar {
  volume: number;
  high: number;
  low: number;
  priceBasis: string | null;
  /** NT8 answered for it whole after the close. Without that it may be a bar fetched mid-session. */
  recorded: boolean;
}

export function dailyBarFor(db: Database, symbol: string, day: SessionDay): DailyBar | null {
  const row = db
    .prepare(
      `SELECT volume, high, low, price_basis AS priceBasis FROM candles
        WHERE symbol = ? AND timeframe = '1d' AND timestamp > ? AND timestamp <= ?
        ORDER BY timestamp DESC LIMIT 1`,
    )
    .get(symbol, day.startUnix, day.endUnix) as Omit<DailyBar, "recorded"> | undefined;
  return row ? { ...row, recorded: answeredWhole(db, symbol, "1d", day) } : null;
}
