import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Database } from "better-sqlite3";
import defaultDb from "../db/connection.js";
import { ensureInstrument, type InstrumentReady } from "../bridge/instruments.js";
import { isRawTimeframe, SUPPORTED_SYMBOLS, SUPPORTED_TIMEFRAMES } from "../core/constants.js";
import { getInstrumentConfig } from "../core/sessions/registry.js";
import {
  SessionClosedError,
  sessionDayRange,
  sessionDaysOverlapping,
} from "../core/sessions/session-day.js";
import { loadCalendar } from "../core/sessions/calendar.js";
import { hoursChangeNotice } from "../core/sessions/hours-changes.js";
import type { SessionDay } from "../core/sessions/types.js";
import type { Candle, Timeframe } from "../core/types.js";
import {
  expectedBarCount,
  expectedCloseStamps,
  mismatchIsEmpty,
  validateSessionDay,
  type ValidationResult,
} from "../core/cache/validator.js";
import { ensureCached, needsFetch } from "../core/cache/fill.js";
import { isConnected as defaultIsConnected } from "../bridge/index.js";
import {
  computeDerivedForSessionDay,
  writeDerivedForSessionDay,
} from "../core/cache/derived.js";
import {
  contractEventsFor,
  describeContractEvent,
  servedContracts,
} from "../core/cache/contracts.js";
import { prefetchManager } from "../prefetch-instance.js";
import { errorResult, jsonResult, type ToolResult } from "./result.js";

// Most fetch round-trips a connected call makes inline (daily batches many days
// into one); bigger plans go to prefetch_candles so a synchronous fill can't
// outlive the MCP tool-call timeout.
export const MAX_INLINE_COLD_DAYS = 10;

// A moved front contract earns a `warning` this long; its note stays for good.
const FRESH_MOVE_SECS = 86_400;

// Session-day query semantics: startUnix is exclusive, endUnix is inclusive
const QUERY_SQL = `SELECT timestamp, open, high, low, close, volume
       FROM candles
      WHERE symbol = ? AND timeframe = ? AND timestamp > ? AND timestamp <= ?
      ORDER BY timestamp ASC
      LIMIT ?`;

export interface GetCandlesArgs {
  symbol: string;
  timeframe: Timeframe;
  start: string;
  end: string;
  limit?: number;
}

// Raw TFs are fetched as themselves; everything else derives from 15m.
function fetchTimeframeFor(requested: Timeframe): Timeframe {
  return isRawTimeframe(requested) ? requested : "15m";
}

export interface GetCandlesDeps {
  db: Database;
  isConnected: () => boolean;
  request: (
    type: string,
    payload: Record<string, unknown>,
    timeoutMs?: number,
  ) => Promise<unknown>;
  ensureInstrument?: (symbol: string) => Promise<InstrumentReady>;
}

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

interface ValidationIssue {
  sessionDay: string;
  status: "empty" | "incomplete";
  extraCount: number;
  sampleExtra?: number[];
  note?: string;
  longestGap?: { seconds: number; after: number };
}

interface ValidationSummary {
  ok: number;
  mismatch: number;
  in_progress: number;
  /** Set when the days were checked at another timeframe than the one served. */
  checked_at?: Timeframe;
  unverified?: number;
  unverified_days?: string[];
  longest_gap?: { session_day: string; seconds: number; after: number };
  issues?: ValidationIssue[];
  in_progress_days?: string[];
}

const MAX_LISTED_UNVERIFIED = 20;

// Final-pass validation over the requested range. Derived TFs are checked
// at the 15m they are built from. Takes the (possibly calendar-refreshed)
// day list — after an observed early close, validation must run against the
// adjusted geometry. `settled`: verdicts already reached for days whose bars
// haven't changed since.
function validateRequestedRange(
  db: Database,
  symbol: string,
  days: readonly SessionDay[],
  timeframe: Timeframe,
  nowUnix: number,
  settled?: ReadonlyMap<string, ValidationResult>,
): ValidationSummary {
  const checkedAt = fetchTimeframeFor(timeframe);
  const summary: ValidationSummary = {
    ok: 0,
    mismatch: 0,
    in_progress: 0,
    ...(checkedAt !== timeframe && { checked_at: checkedAt }),
  };
  const issues: ValidationIssue[] = [];
  const inProgressDays: string[] = [];
  const unverifiedDays: string[] = [];

  for (const day of days) {
    const r = settled?.get(day.label) ?? validateSessionDay(db, symbol, day, checkedAt, nowUnix);
    const f = r.facts;
    if (f !== undefined && f.bars > 0 && f.gapSecs > (summary.longest_gap?.seconds ?? 0)) {
      summary.longest_gap = { session_day: day.label, seconds: f.gapSecs, after: f.gapFrom };
    }
    if (r.status === "skipped") {
      summary.in_progress++;
      inProgressDays.push(day.label);
    } else if (r.status === "ok") {
      summary.ok++;
      if (r.unverified) unverifiedDays.push(day.label);
    } else {
      summary.mismatch++;
      const extra = f?.offGrid ?? [];
      issues.push({
        sessionDay: r.sessionDay,
        status: mismatchIsEmpty(r) ? "empty" : "incomplete",
        extraCount: extra.length,
        ...(extra.length > 0 && { sampleExtra: extra.slice(0, 6) }),
        ...(r.note !== undefined && { note: r.note }),
        ...(f !== undefined && f.bars > 0 && { longestGap: { seconds: f.gapSecs, after: f.gapFrom } }),
      });
    }
  }

  if (unverifiedDays.length > 0) {
    summary.unverified = unverifiedDays.length;
    summary.unverified_days = unverifiedDays.slice(0, MAX_LISTED_UNVERIFIED);
  }
  if (issues.length > 0) summary.issues = issues;
  if (inProgressDays.length > 0) summary.in_progress_days = inProgressDays;
  return summary;
}

export function createGetCandlesHandler(deps: GetCandlesDeps) {
  return async ({
    symbol,
    timeframe,
    start,
    end,
    limit = 500,
  }: GetCandlesArgs): Promise<ToolResult> => {
    const ready = await (deps.ensureInstrument ?? ensureInstrument)(symbol);
    if (!ready.ok) return errorResult(ready.error);

    if (!ISO_DATE_RE.test(start) || !ISO_DATE_RE.test(end)) {
      return errorResult("Invalid date format. Use YYYY-MM-DD.");
    }

    // Resolve start/end as session-days in the instrument's session
    // timezone. startUnix is exclusive; endUnix is inclusive (D.2).
    const config = getInstrumentConfig(symbol);
    const calendar = loadCalendar(deps.db, config.session.name);
    let startTs: number;
    let endTs: number;
    try {
      const startRange = sessionDayRange(start, config.session, calendar);
      const endRange = sessionDayRange(end, config.session, calendar);
      startTs = startRange.startUnix;
      endTs = endRange.endUnix;
    } catch (err) {
      if (err instanceof SessionClosedError) {
        return errorResult(
          `"${err.label}" is a market holiday${err.description ? ` (${err.description})` : ""} — no session that day. Pick an adjacent trading day.`,
        );
      }
      const m = err instanceof Error ? err.message : String(err);
      return errorResult(`Invalid session-day for ${symbol}: ${m}`);
    }

    if (startTs >= endTs) {
      return errorResult(`start session-day ${start} is not before end session-day ${end}`);
    }

    const requestedDays = sessionDaysOverlapping(startTs, endTs, config.session, calendar);
    const matched = requestedDays.reduce(
      (acc, day) => acc + expectedBarCount(day, timeframe),
      0,
    );
    if (matched > limit) {
      return errorResult(
        `Range [${start}, ${end}] at ${timeframe} holds ~${matched} bars, over the limit ${limit}. ` +
          `If the range is already cached, narrow it or re-issue with limit >= ${matched}. ` +
          `If it still needs fetching from NinjaTrader, start a background prefetch_candles job instead, then re-read here.`,
      );
    }

    const rawTF = fetchTimeframeFor(timeframe);
    const nowUnix = Math.floor(Date.now() / 1000);

    const fillResult = await ensureCached(
      deps.db,
      symbol,
      startTs,
      endTs,
      rawTF,
      config.session,
      {
        isConnected: deps.isConnected,
        request: deps.request,
      },
      nowUnix,
      calendar,
      MAX_INLINE_COLD_DAYS,
    );

    if (fillResult.refusedWindows !== undefined) {
      const coldDays = fillResult.classifications.filter((c) => needsFetch(c.class)).length;
      return errorResult(
        `Range [${start}, ${end}] has ${coldDays} session-day(s) not yet cached at ${rawTF} — ` +
          `${fillResult.refusedWindows} fetches, over the inline maximum of ${MAX_INLINE_COLD_DAYS}. Start a background job: ` +
          `prefetch_candles {symbol: "${symbol}", timeframe: "${rawTF}", start: "${start}", end: "${end}"}, ` +
          `poll prefetch_status until it completes, then re-issue this get_candles.`,
      );
    }

    if (fillResult.windowsFetched > 0) {
      console.error(
        `[get_candles] filled ${fillResult.windowsFetched} window(s) for ${symbol} ${rawTF}; days=${fillResult.fetchedDays.join(",")}`,
      );
    }

    const isDerived = !isRawTimeframe(timeframe);

    // The fill's verdicts stand only if it attempted no fetch: a fetch can rewrite
    // days it never asked for, and so can another conversation while it waits.
    const settledAtRaw = new Map<string, ValidationResult>();
    const noFetchAttempted =
      fillResult.windowsFetched === 0 &&
      fillResult.windowsFailed === 0 &&
      !fillResult.simFeedRejected;
    for (const c of noFetchAttempted ? fillResult.classifications : []) {
      if (c.class === "complete" && c.validation) settledAtRaw.set(c.day.label, c.validation);
    }

    // No fetch path fixes derived rows that diverge from their 15m backing —
    // fill/prefetch classify at the raw TF and skip the day. Derived rows are
    // a pure function of the cached 15m, so re-derive locally.
    if (isDerived) {
      const count15mStmt = deps.db.prepare(
        `SELECT COUNT(*) AS c FROM candles
          WHERE symbol = ? AND timeframe = '15m' AND timestamp > ? AND timestamp <= ?`,
      );
      const healable = requestedDays.filter(
        (day) =>
          day.endUnix <= nowUnix &&
          (count15mStmt.get(symbol, day.startUnix, day.endUnix) as { c: number }).c > 0,
      );
      if (healable.length > 0) {
        const cal = calendar;
        const cachedStampsStmt = deps.db.prepare(
          `SELECT timestamp FROM candles
            WHERE symbol = ? AND timeframe = ? AND timestamp > ? AND timestamp <= ?
            ORDER BY timestamp ASC`,
        );
        const healed: string[] = [];
        for (const day of healable) {
          const computed = computeDerivedForSessionDay(deps.db, symbol, day, config, cal, nowUnix);
          // Recompute would emit exactly the cached stamps: skip the write churn.
          let differs = false;
          for (const [tf, aggCandles] of computed) {
            const cached = (
              cachedStampsStmt.all(symbol, tf, day.startUnix, day.endUnix) as Array<{
                timestamp: number;
              }>
            ).map((r) => r.timestamp);
            if (
              cached.length !== aggCandles.length ||
              cached.some((t, i) => t !== aggCandles[i].timestamp)
            ) {
              differs = true;
              break;
            }
          }
          if (!differs) continue;
          deps.db.transaction(() => {
            writeDerivedForSessionDay(deps.db, symbol, day, config.session, computed);
          })();
          healed.push(day.label);
        }
        if (healed.length > 0) {
          console.error(
            `[get_candles] re-derived ${healed.length} day(s) whose derived rows diverged from their 15m backing for ${symbol}: ${healed.join(",")}`,
          );
        }
      }
    }

    const validation = validateRequestedRange(
      deps.db,
      symbol,
      requestedDays,
      timeframe,
      nowUnix,
      settledAtRaw,
    );

    const stmt = deps.db.prepare(QUERY_SQL);
    const rowsRaw = stmt.all(symbol, timeframe, startTs, endTs, limit) as Candle[];

    // Rows outside every session-day window are residue (unfiltered seeds,
    // geometry shifts) that validation and the purge can't see — serving them
    // would present untrusted bars as clean. Excluded, never deleted: they may
    // be real bars orphaned by a calendar edit. LIMIT applies pre-filter, so
    // heavy residue can push canonical rows out; `truncated` keeps that loud.
    // Relies on rows and days both being in time order.
    const rows: Candle[] = [];
    let di = 0;
    for (const r of rowsRaw) {
      while (di < requestedDays.length && r.timestamp > requestedDays[di].endUnix) di++;
      if (di < requestedDays.length && r.timestamp > requestedDays[di].startUnix) rows.push(r);
    }

    // The geometry gate keys on expected bars, but actual rows can exceed it
    // (orphan partials). Counted per session-day so inter-session residue
    // can't skew the math.
    const dayCountStmt = deps.db.prepare(
      `SELECT COUNT(*) AS c FROM candles
        WHERE symbol = ? AND timeframe = ? AND timestamp > ? AND timestamp <= ?`,
    );
    const totalInRange = requestedDays.reduce(
      (acc, d) =>
        acc + (dayCountStmt.get(symbol, timeframe, d.startUnix, d.endUnix) as { c: number }).c,
      0,
    );
    const truncated = totalInRange > rows.length;

    // From the flat range minus the per-day sum, not the served rows — the
    // LIMIT clips those, undercounting whenever residue falls past the clip.
    const { c: flatInRange } = dayCountStmt.get(symbol, timeframe, startTs, endTs) as {
      c: number;
    };
    const interSessionExcluded = flatInRange - totalInRange;

    const served = servedContracts(deps.db, symbol, timeframe, requestedDays);
    const labels = requestedDays.map((d) => d.label).sort();
    const contractEvents =
      labels.length > 0
        ? contractEventsFor(deps.db, symbol, labels[0], labels[labels.length - 1])
        : [];
    const contractNotes = [
      ...served.mixedDays.map((m) => {
        const refetched = fillResult.fetchedDays.includes(m.day);
        return (
          `${m.day}: ${m.contracts.length} contracts served (${m.contracts.join(", ")}) — mixed day. ` +
          (refetched
            ? "It was re-fetched just now and NinjaTrader sent no bars to assign its front contract; " +
              "prefetch a timeframe not yet cached for that day to assign it."
            : "It is re-fetched automatically on the next read with NinjaTrader connected, which " +
              "assigns one front contract and hides the other.")
        );
      }),
      ...contractEvents.map(describeContractEvent),
    ];
    // Complete and single-contract, but not the bars an earlier read returned.
    const freshMoves = contractEvents.filter(
      (e) => e.kind === "reassigned" && nowUnix - e.lastTs <= FRESH_MOVE_SECS,
    );

    // Every bar is stamped with the end of its period, so one whose stamp is
    // still in the future is forming: its high/low/close keep moving until
    // then and only its `open` is settled. Consumers must not read H/L/C off
    // a partial bar — that is information from later than now.
    let partialBars = 0;
    for (const row of rows) {
      if (row.timestamp > nowUnix) {
        row.partial = true;
        partialBars++;
      }
    }

    // A derived bar inside an in-progress day whose stamp is off the expected
    // grid is a partial-bucket leftover. Closed days are covered by validation.
    if (isDerived) {
      for (const day of requestedDays) {
        if (day.endUnix <= nowUnix) continue;
        const expectedSet = new Set(expectedCloseStamps(day, timeframe));
        for (const row of rows) {
          if (row.partial) continue;
          if (row.timestamp <= day.startUnix || row.timestamp > day.endUnix) continue;
          if (!expectedSet.has(row.timestamp)) {
            row.partial = true;
            partialBars++;
          }
        }
      }
    }

    // Compose the warning string. Preserve the legacy
    // "NinjaTrader is not connected" guidance verbatim — existing
    // callers/tests pattern-match on it.
    let warning: string | undefined;
    if (fillResult.simFeedRejected) {
      warning =
        rows.length === 0
          ? `You're connected to NinjaTrader's Simulated Data Feed — its bars are synthetic (random-walk), not real ${symbol} prices — so they were rejected, not cached. No real data is cached for this range yet. Connect a real data feed and re-run.`
          : `You're connected to NinjaTrader's Simulated Data Feed. The ${rows.length} bar(s) returned here are REAL data cached from an earlier real-feed fetch — they will NOT match your Sim chart, and in-progress days aren't refreshed while on Sim. Reconnect a real feed for live-consistent data.`;
    } else if (fillResult.bridgeDisconnected && rows.length === 0) {
      warning = `No cached data for ${symbol} ${timeframe} in this range. NinjaTrader is not connected — start NT8 with the McpBridge addon to fetch live data.`;
    } else if (served.mixedDays.length > 0) {
      // Ahead of the generic gap message: the unfilled window IS the mixed day.
      warning =
        `${served.mixedDays.length} session-day(s) serve bars from more than one contract at ${timeframe} — ` +
        "prices jump by the inter-contract spread inside the day. " +
        (fillResult.bridgeDisconnected
          ? "NinjaTrader is not connected, so they could not be re-fetched; the next read with it connected does that. "
          : "") +
        "See `contract_notes`.";
    } else if (fillResult.windowsFailed > 0) {
      const summary = fillResult.errors
        .slice(0, 3)
        .map((e) => `${e.window} (${e.message})`)
        .join("; ");
      const more =
        fillResult.errors.length > 3
          ? ` …and ${fillResult.errors.length - 3} more`
          : "";
      const conn = fillResult.bridgeDisconnected
        ? " NinjaTrader is not connected — start NT8 with the McpBridge addon."
        : "";
      warning = `Could not fill ${fillResult.windowsFailed} gap(s): ${summary}${more}.${conn}`;
    } else if (truncated) {
      warning = `Response truncated: the range holds ${totalInRange} rows at ${timeframe} but only ${rows.length} were returned (limit ${limit}). Actual rows exceed expected geometry — likely orphan partial bars; see \`validation.issues\`.`;
    } else if (validation.mismatch > 0) {
      warning =
        `Cache validation flagged ${validation.mismatch} session-day(s) at ${validation.checked_at ?? timeframe}; each \`validation.issues\` note says why. ` +
        `A day NinjaTrader already answered for after its close is not re-fetched automatically: prefetch_candles with refetch: true asks again. ` +
        `Off-grid bars on a holiday early close mean the session calendar is stale: connect NT8 to sync it, or add a manual session_calendar row.`;
    } else if (validation.unverified) {
      warning =
        `${validation.unverified} session-day(s) were fetched after their close but have no daily bar from NinjaTrader to check them against, ` +
        "so a hole in them would not show. See `validation.unverified_days`.";
    } else if (interSessionExcluded > 0) {
      warning = `${interSessionExcluded} cached row(s) stamped between session-day windows were excluded from this response — legacy residue (pre-fix seed or session-geometry changes), invisible to validation.`;
    } else if (freshMoves.length > 0) {
      warning = `The front contract moved on ${freshMoves.length} session-day(s) in this range within the last 24 hours — their bars now come from a different contract than an earlier read returned. See \`contract_notes\`.`;
    }

    // The single trust bit a consumer checks before relying on the data.
    // In-progress days don't falsify it (their forming bars carry
    // `partial: true` instead — see partial_bars).
    const dataComplete =
      validation.mismatch === 0 &&
      fillResult.windowsFailed === 0 &&
      !fillResult.bridgeDisconnected &&
      !fillResult.simFeedRejected &&
      !truncated &&
      served.mixedDays.length === 0;

    const hoursChanged =
      requestedDays.length > 0
        ? hoursChangeNotice(deps.db, symbol, config.session, requestedDays[0].endUnix)
        : undefined;

    return jsonResult({
      symbol,
      timeframe,
      count: rows.length,
      // Expected bar count for the full range from session geometry —
      // count < matched means bars are genuinely absent (gap), never
      // silently clipped.
      matched,
      truncated,
      data_complete: dataComplete,
      ...(partialBars > 0 && { partial_bars: partialBars }),
      ...(interSessionExcluded > 0 && {
        inter_session_rows_excluded: interSessionExcluded,
      }),
      // Signals go ahead of the bars: a client that truncates keeps the head.
      ...(warning && { warning }),
      ...(hoursChanged !== undefined && { trading_hours_changed: hoursChanged }),
      contracts: served.contracts,
      ...(contractNotes.length > 0 && { contract_notes: contractNotes }),
      validation,
      candles: rows,
    });
  };
}

export function registerGetCandles(server: McpServer): void {
  const handler = createGetCandlesHandler({
    db: defaultDb,
    isConnected: defaultIsConnected,
    // Inline fills ride the prefetch manager's high-priority lane — all
    // candle traffic is single-flight, interactive calls first.
    request: (type, payload, timeoutMs) =>
      prefetchManager.scheduledRequest(type, payload, timeoutMs),
  });

  server.tool(
    "get_candles",
    "Fetch OHLCV candlestick data for a futures symbol. Returns bars from a local SQLite cache; on any gap in the requested [start, end] range, the missing session-day(s) are auto-fetched from NinjaTrader at the raw timeframe (1s/5s/15s/1m/5m/1d direct, all other TFs from 15m), ingested with day-aligned overwrites, then served. In-progress (today's) session-days are always refetched; on derived TFs (30m-8h) the still-forming bar of an in-progress session carries `partial: true` (`partial_bars` counts them) — do NOT use partial bars for pattern detection. Closed days are checked against their 1d bar (derived TFs at 15m): `validation.unverified_days` have none fetched after the close, `validation.longest_gap` is the longest stretch without a bar, and an issue day NinjaTrader already answered for is not refetched — prefetch_candles refetch:true asks again. Note: on a declared holiday whose early-close time isn't known yet, the real final bar may stay flagged partial until the template close passes. Fails closed when the range's session geometry holds more bars than `limit` — it never silently truncates; pass a larger `limit` explicitly for big pulls. For a bounded/specific date range (backtest windows, batch pulls, exact dates), resolve and confirm the dates via resolve_session_days BEFORE fetching (its barCountEstimate sizes `limit`); for exploratory reads, prefer over-fetching (pad the range) over precision. Cold multi-day fills are capped: a call needing more than 10 uncached session-days is refused — start a background prefetch_candles job for those, then read from here once cached. `contracts` names the contract(s) the bars came from; `contract_notes`, when present, lists contract disputes on those days (a front assignment that moved at a roll, bars arriving under another contract, a day still serving two contracts) — read it before trusting price levels across a roll.",
    {
      symbol: z.string().describe(`Futures symbol (${SUPPORTED_SYMBOLS.join(", ")})`),
      timeframe: z
        .enum(SUPPORTED_TIMEFRAMES as [Timeframe, ...Timeframe[]])
        .describe(
          "Candle timeframe. 1s, 5s, 15s, 1m, 5m and 1d are raw parallel streams; 30m–8h derive from 15m. The sub-minute TFs are DENSE — per session-day roughly 82,800 buckets at 1s, 16,560 at 5s, 5,520 at 15s — so they always need an explicit `limit`, are meant for engine consumption, and should be filled via prefetch_candles rather than inline here. 1m (~1,380 per session-day) needs an explicit `limit` too. They are also SPARSE: NT8 emits no bar for a bucket that saw no tick, so a 1s day legitimately returns well under its 82,800 buckets (>=14% absent) and that is not a gap. 1d is exactly one bar per session-day. Every bar is stamped at the END of its period, so the one still forming carries a future timestamp and `partial: true` until that period ends (for 1d, the session close).",
        ),
      start: z
        .string()
        .describe(
          "Start session-day (YYYY-MM-DD) interpreted in the instrument's session timezone. For NQ/ES/YM/RTY this is the CME ETH session ending at 17:00 ET on the named date. Worked example: for NQ, '2026-05-01' = bars from Apr 30 18:00 ET through May 1 17:00 ET.",
        ),
      end: z
        .string()
        .describe(
          "End session-day (YYYY-MM-DD) interpreted in the instrument's session timezone, inclusive. Same convention as `start`.",
        ),
      limit: z
        .number()
        .optional()
        .default(500)
        .describe(
          "Maximum number of candles to return (default 500). The tool refuses fail-closed when the range's expected bar count exceeds this; size it up front with resolve_session_days.barCountEstimate.",
        ),
    },
    handler,
  );
}
