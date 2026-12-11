import { REGISTRY } from "./sessions/registry.js";
import type {
  LiveTimeframe,
  RawTimeframe,
  SubMinuteTimeframe,
  Timeframe,
} from "./types.js";

// Single source of truth for which symbols the system supports: derived
// from the session-config registry. Adding a symbol = adding a registry entry;
export const SUPPORTED_SYMBOLS: readonly string[] = Object.keys(REGISTRY);

export const SUPPORTED_TIMEFRAMES: Timeframe[] = [
  "1s", "5s", "15s", "1m", "5m", "15m", "30m", "1h", "2h", "4h", "8h", "1d",
];

// Persisted directly from NT8, not derived by aggregation. "1d" is raw
// rather than bucketed from 15m — daily history reaches back further than
// the intraday cache does.
export const RAW_TIMEFRAMES: ReadonlyArray<RawTimeframe> = [
  "1s", "5s", "15s", "1m", "5m", "15m", "1d",
];

// The subset of raw TFs the live bar feed can stream. Daily is a
// historical-fetch-only stream: a "live" daily bar would emit once per
// session, and the heal/gap machinery is built on intraday grids.
export const LIVE_TIMEFRAMES: ReadonlyArray<LiveTimeframe> = [
  "1s", "5s", "15s", "1m", "5m", "15m",
];

// "1d" has no fixed period: its single bar spans the session-day.
export const SECONDS_PER_TIMEFRAME: Record<Exclude<Timeframe, "1d">, number> = {
  "1s": 1,
  "5s": 5,
  "15s": 15,
  "1m": 60,
  "5m": 300,
  "15m": 900,
  "30m": 1800,
  "1h": 3600,
  "2h": 7200,
  "4h": 14400,
  "8h": 28800,
};

export const SUB_MINUTE_TIMEFRAMES: ReadonlyArray<SubMinuteTimeframe> = ["1s", "5s", "15s"];

// `ReadonlyArray.includes` isn't a type guard; these narrow without a cast.
export function isRawTimeframe(tf: Timeframe): tf is RawTimeframe {
  return (RAW_TIMEFRAMES as ReadonlyArray<Timeframe>).includes(tf);
}

export function isLiveTimeframe(tf: Timeframe): tf is LiveTimeframe {
  return (LIVE_TIMEFRAMES as ReadonlyArray<Timeframe>).includes(tf);
}

export function isSubMinuteTimeframe(tf: Timeframe): tf is SubMinuteTimeframe {
  return (SUB_MINUTE_TIMEFRAMES as ReadonlyArray<Timeframe>).includes(tf);
}
