import type { Database } from "better-sqlite3";
import type { SessionDay } from "../sessions/types.js";
import type { Timeframe } from "../types.js";
import { SECONDS_PER_TIMEFRAME } from "../constants.js";
import { isImportedSource } from "../../bridge/data-source.js";
import {
  answeredWhole,
  AS_TRADED,
  dailyBarFor,
  measureSessionDay,
  recordsBeganAt,
  type DailyBar,
  type DayFacts,
} from "./day-records.js";

/**
 * Daily geometry: exactly ONE bar per session-day, close-stamped at the
 * session's end — the same convention every other TF uses for its final bar.
 *
 * This is the cache's canonical stamp, not necessarily the stamp NT8 hands
 * over: the ingest path re-stamps incoming daily bars onto their session-day's
 * `endUnix` (see normalizeDailyStamps in bridge/ingest.ts) so that every
 * validator, purge and query below stays pure session geometry.
 */
function isDaily(tf: Timeframe): tf is "1d" {
  return tf === "1d";
}

// NT8's tick, minute and day stores drift by a fraction of a percent; a real hole is far larger.
export const DAILY_VOLUME_TOLERANCE = 0.005;

/**
 * Expected bar count for one (session-day, timeframe) from pure session
 * geometry: full periods within (startUnix, endUnix] plus a trailing stub
 * bar when the period doesn't evenly divide the session duration. Shared
 * by the get_candles fail-closed gate, prefetch's estimate and
 * resolve_session_days' barCountEstimate. It is an upper bound: NT8 emits no
 * bar for a bucket that saw no trade.
 *
 * A session-day holds exactly one "1d" bar, by definition.
 */
export function expectedBarCount(
  sd: Pick<SessionDay, "startUnix" | "endUnix">,
  tf: Timeframe,
): number {
  if (isDaily(tf)) return 1;
  const period = SECONDS_PER_TIMEFRAME[tf];
  const duration = sd.endUnix - sd.startUnix;
  return Math.floor(duration / period) + (duration % period !== 0 ? 1 : 0);
}

/**
 * The close-stamps session geometry allows for one (session-day, timeframe):
 * full periods from the session start, plus a stub at the close when the
 * period doesn't divide the duration. Works off resolved unix bounds, so
 * calendar-adjusted days get their adjusted stub automatically — including
 * "1d", whose single stamp IS the (possibly early) close.
 */
export function expectedCloseStamps(
  sd: Pick<SessionDay, "startUnix" | "endUnix">,
  tf: Timeframe,
): number[] {
  if (isDaily(tf)) return [sd.endUnix];
  const periodSeconds = SECONDS_PER_TIMEFRAME[tf];
  const duration = sd.endUnix - sd.startUnix;
  const hasStub = duration % periodSeconds !== 0;
  const fullBarCount = expectedBarCount(sd, tf) - (hasStub ? 1 : 0);
  const expected: number[] = [];
  for (let i = 1; i <= fullBarCount; i++) {
    expected.push(sd.startUnix + i * periodSeconds);
  }
  if (hasStub) expected.push(sd.endUnix);
  return expected;
}

/**
 * The `source` of a session-day's rows, or null if empty.
 *
 * One row is enough: a session-day has exactly one writer (fill path or
 * importer, never both), so provenance can't be mixed within it.
 */
export function sessionDaySource(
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

/** A mismatched day with zero cached bars is "empty"; anything else is
 *  "incomplete"/"partial". Single home so consumers can't drift. */
export function mismatchIsEmpty(r: Pick<ValidationResult, "facts">): boolean {
  return (r.facts?.bars ?? 0) === 0;
}

export type ValidationStatus = "ok" | "mismatch" | "skipped";

export interface ValidationResult {
  sessionDay: string; // session-day label, e.g. "2026-05-01"
  symbol: string;
  timeframe: Timeframe;
  status: ValidationStatus;
  skipReason?: string;
  /** What the cache serves for the day. Absent when skipped. */
  facts?: DayFacts;
  /** Why the day failed. */
  note?: string;
  /** NT8 answered for the whole day after its close: an empty bucket in it is a bucket with no trades. */
  answered?: true;
  /** Passed, but with no 1d bar NT8 answered for after the close to check it against. */
  unverified?: true;
}

function sameOrBeyond(a: number, b: number): boolean {
  // Both sides are the same exchange prints; allow only SQLite REAL round-trip drift.
  return a - b >= -Math.max(Math.abs(a), Math.abs(b)) * 1e-9;
}

/** Evidence of missing bars: a hole can only make a day short of its 1d bar. */
function dailyDefect(facts: DayFacts, daily: DailyBar): string | undefined {
  const defects: string[] = [];
  if (facts.volume < daily.volume * (1 - DAILY_VOLUME_TOLERANCE)) {
    const pct = ((1 - facts.volume / daily.volume) * 100).toFixed(2);
    defects.push(`volume ${facts.volume} is ${pct}% short of the 1d bar's ${daily.volume}`);
  }
  const pricesCompare = facts.priceBasis === AS_TRADED && daily.priceBasis === AS_TRADED;
  if (pricesCompare && facts.high !== null && !sameOrBeyond(facts.high, daily.high)) {
    defects.push(`high ${facts.high} is below the 1d bar's ${daily.high}`);
  }
  if (pricesCompare && facts.low !== null && !sameOrBeyond(-facts.low, -daily.low)) {
    defects.push(`low ${facts.low} is above the 1d bar's ${daily.low}`);
  }
  return defects.length > 0 ? defects.join("; ") : undefined;
}

export const NOT_ANSWERED_NOTE = "not fetched from NinjaTrader since the day closed";

/**
 * The verdict for one closed (session-day, raw timeframe).
 *
 * A day passes only once NT8 has answered for it whole after its close: bars
 * captured mid-session can miss the tail and still agree with the 1d bar. The
 * one exception is a day that closed before this cache recorded answers, which
 * passes on agreeing with a 1d bar NT8 did answer for.
 *
 * The session grid only catches bars that should not exist (off-grid or
 * out-of-session stamps). Whether bars are missing is read off the day's 1d
 * bar: volume more than DAILY_VOLUME_TOLERANCE short of it, or (on as-traded
 * bars) a high below / low above it, fails the day. A 1d bar fetched mid-session understates the
 * day, so it can still show a hole but cannot show the day whole: an answered
 * day with no 1d bar NT8 answered for is marked `unverified`. An empty bucket
 * is never a defect by itself.
 *
 * Imported days are not checked against NT8. In-progress days are "skipped".
 */
export function validateSessionDay(
  db: Database,
  symbol: string,
  sessionDay: SessionDay,
  timeframe: Timeframe,
  nowUnix: number,
): ValidationResult {
  const base = { sessionDay: sessionDay.label, symbol, timeframe };
  if (sessionDay.endUnix > nowUnix) {
    return { ...base, status: "skipped", skipReason: "in-progress" };
  }

  const facts = measureSessionDay(db, symbol, timeframe, sessionDay);
  const answered = answeredWhole(db, symbol, timeframe, sessionDay);
  const result = { ...base, facts, ...(answered && { answered: true as const }) };

  if (facts.offGrid.length > 0) {
    return {
      ...result,
      status: "mismatch",
      note: `${facts.offGrid.length} bar(s) off the ${timeframe} session grid`,
    };
  }
  if (facts.bars === 0) {
    return {
      ...result,
      status: "mismatch",
      note: answered
        ? "NinjaTrader answered for this day after its close with no bars"
        : NOT_ANSWERED_NOTE,
    };
  }
  if (isImportedSource(sessionDaySource(db, symbol, sessionDay, timeframe))) {
    return { ...result, status: "ok" };
  }
  if (isDaily(timeframe)) {
    return answered
      ? { ...result, status: "ok" }
      : { ...result, status: "mismatch", note: NOT_ANSWERED_NOTE };
  }

  const daily = dailyBarFor(db, symbol, sessionDay);
  const note = daily === null ? undefined : dailyDefect(facts, daily);
  if (note !== undefined) return { ...result, status: "mismatch", note };
  if (answered) {
    return { ...result, status: "ok", ...(!daily?.recorded && { unverified: true as const }) };
  }
  if (daily?.recorded && sessionDay.endUnix < recordsBeganAt(db)) {
    return { ...result, status: "ok" };
  }
  return { ...result, status: "mismatch", note: NOT_ANSWERED_NOTE };
}
