import type { Database } from "better-sqlite3";
import db from "../db/connection.js";
import { isRawTimeframe, RAW_TIMEFRAMES } from "../core/constants.js";
import { getInstrumentConfig } from "../core/sessions/registry.js";
import {
  makeSessionDayResolver,
  sessionDayAtOrBefore,
  sessionDayRange,
} from "../core/sessions/session-day.js";
import { loadCalendar } from "../core/sessions/calendar.js";
import { expectedRawGrid, purgeOffGridRawRows } from "../core/cache/purge.js";
import {
  DERIVED_TIMEFRAMES,
  recomputeDerivedForSessionDay,
} from "../core/cache/derived.js";
import {
  describeReconcileMismatch,
  normalizeDailyStamps,
  reconcileAnsweredIntraday,
  reconcileDailyAgainstIntraday,
  summarizeConventions,
  type DailyReconcileResult,
} from "../core/cache/daily.js";
import type { SessionDay } from "../core/sessions/types.js";
import type { Candle, Timeframe } from "../core/types.js";
import { onMessage, type SentRequest } from "./index.js";
import { isSimulatedFeed } from "./data-source.js";
import {
  canonicalContract,
  contractForLabel,
  sameContract,
  windowsFromResponse,
} from "./contract-windows.js";
import {
  assignFrontContract,
  frontContractFor,
  recordContractEvent,
  replaceUnattestedTwins,
  soleAttestedContract,
} from "../core/cache/contracts.js";
import { recordAnsweredDays } from "../core/cache/day-records.js";
import { UNATTESTED_CONTRACT } from "../db/schema.js";
import type { BarCloseMessage, CandlesResponseMessage } from "./protocol.js";

// Exported: the live runtime applies the same gate before /feed publish.
export function isValidCandle(c: Candle): boolean {
  return (
    Number.isInteger(c.timestamp) &&
    c.timestamp > 0 &&
    Number.isFinite(c.open) && c.open > 0 &&
    Number.isFinite(c.high) && c.high > 0 &&
    Number.isFinite(c.low) && c.low > 0 &&
    Number.isFinite(c.close) && c.close > 0 &&
    Number.isFinite(c.volume) && c.volume >= 0 &&
    // OHLC ordering: the body must sit inside the range.
    c.low <= Math.min(c.open, c.close) &&
    Math.max(c.open, c.close) <= c.high
  );
}

export interface IngestResult {
  inserted: number;
  // Invalid OHLCV, outside any session-day, or off a closed day's grid.
  dropped: number;
  aggregated: Record<string, number>;
  // "1d" only: session-days whose ingested daily bar disagreed with the
  // intraday bars already cached for that same day. Non-empty means the daily
  // stream is filed against the wrong sessions (or the wrong contract) — the
  // rows are still written, but nothing downstream should trust them yet.
  dailyMismatches?: DailyReconcileResult[];
}

export interface IngestOptions {
  // "day-refill" (whole-day fetch) deletes off-grid raw rows on the closed
  // days it touches; "append" (bar_close, direct callers) never deletes.
  mode?: "day-refill" | "append";
  nowUnix?: number;
  // Basis the bridge reported for these bars ('as_traded' | 'back_adjusted' |
  // 'unknown'), from the merge policy that served the fetch. Stored per row so
  // a merge-policy change is visible instead of silently mixing two price
  // series. Undefined leaves the column NULL, which reads as unknown.
  priceBasis?: string;
  // NT8 FullName, per session-DAY: one merged fetch can span a roll and serve
  // a different contract each side of it.
  contractForDay?: (sessionDayLabel: string) => string | null;
  // NT8 served one contract's own bars (DoNotMerge, or no rollover table).
  unmerged?: boolean;
}

export function ingestCandles(
  symbol: string,
  timeframe: Timeframe,
  candles: Candle[],
  // Injectable for tests; production callers use the shared connection.
  database: Database = db,
  opts: IngestOptions = {},
): IngestResult {
  if (!isRawTimeframe(timeframe)) {
    throw new Error(
      `ingestCandles: timeframe '${timeframe}' is not a raw TF — only ${RAW_TIMEFRAMES.join(", ")} can be ingested directly`,
    );
  }

  let dropped = 0;
  const valid: Candle[] = [];
  for (const c of candles) {
    if (isValidCandle(c)) {
      valid.push(c);
    } else {
      dropped++;
      console.error(
        `[ingest] skipping invalid candle for ${symbol} ${timeframe}: ${JSON.stringify(c)}`,
      );
    }
  }

  const aggregated: Record<string, number> = Object.fromEntries(
    DERIVED_TIMEFRAMES.map((tf) => [tf, 0]),
  );

  if (valid.length === 0) return { inserted: 0, dropped, aggregated };

  const config = getInstrumentConfig(symbol);
  const calendar = loadCalendar(database, config.session.name);
  const mode = opts.mode ?? "append";
  const nowUnix = opts.nowUnix ?? Math.floor(Date.now() / 1000);

  const inSession: Array<{ candle: Candle; sessionDayLabel: string }> = [];
  const perDayCount = new Map<string, number>();
  const resolveDay = makeSessionDayResolver(config.session, calendar);

  // Daily bars carry whatever stamp NT8's provider uses; the cache stores one
  // canonical stamp — the session close. Re-stamp first, then let the shared
  // path below place them exactly like any other raw bar.
  let toPlace: readonly Candle[] = valid;
  let normalizedDaily: ReturnType<typeof normalizeDailyStamps>["bars"] = [];
  if (timeframe === "1d") {
    const norm = normalizeDailyStamps(valid, resolveDay);
    normalizedDaily = norm.bars;
    toPlace = norm.bars.map((b) => b.candle);
    for (const c of norm.unresolved) {
      dropped++;
      console.error(
        `[ingest] dropping 1d bar for ${symbol} at unix=${c.timestamp} — in no session-day for template "${config.session.name}"`,
      );
    }
    if (norm.bars.length > 0) {
      const restamped = norm.bars.filter((b) => b.convention !== "session_close").length;
      console.error(
        `[ingest] 1d stamp convention for ${symbol}: ${summarizeConventions(norm.bars)}` +
          (restamped > 0 ? ` (${restamped} bar(s) re-stamped onto the session close)` : ""),
      );
    }
  }

  for (const c of toPlace) {
    const sd = resolveDay(c.timestamp);
    if (sd === null) {
      dropped++;
      console.error(
        `[ingest] dropping bar for ${symbol} ${timeframe} at unix=${c.timestamp} — not in any session-day for template "${config.session.name}"`,
      );
      continue;
    }
    inSession.push({ candle: c, sessionDayLabel: sd.label });
    perDayCount.set(sd.label, (perDayCount.get(sd.label) ?? 0) + 1);
  }

  if (inSession.length === 0) return { inserted: 0, dropped, aggregated };

  // 'unknown' is stored as NULL — a literal "unknown" would group as if it
  // were a basis of its own.
  const priceBasis =
    opts.priceBasis && opts.priceBasis !== "unknown" ? opts.priceBasis : null;

  const insertStmt = database.prepare(
    `INSERT OR REPLACE INTO bars
       (symbol, timeframe, timestamp, open, high, low, close, volume, price_basis, contract, front)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );

  let inserted = 0;
  // Doubles as a screen on incoming bars, so a mis-stamped bar the provider
  // keeps re-sending can't be re-planted after each purge.
  const closedDayGrid = new Map<string, Set<number>>();
  const rowContractByDay = new Map<string, string>();
  const frontByDay = new Map<string, 0 | 1>();
  let stampsByDay: Map<string, number[]> | null = null;
  const stampsFor = (label: string): number[] => {
    if (stampsByDay === null) {
      stampsByDay = new Map();
      for (const { candle, sessionDayLabel } of inSession) {
        const list = stampsByDay.get(sessionDayLabel);
        if (list) list.push(candle.timestamp);
        else stampsByDay.set(sessionDayLabel, [candle.timestamp]);
      }
    }
    return stampsByDay.get(label) ?? [];
  };

  const tx = database.transaction(() => {
    for (const [label, count] of perDayCount) {
      const range = sessionDayRange(label, config.session, calendar);
      const day: SessionDay = { label, ...range };
      const incoming = opts.contractForDay?.(label) ?? null;
      const current = frontContractFor(database, symbol, label);
      // An unattested refill files under the day's existing contract; an
      // unattested live bar stays unattested.
      const rowContract =
        incoming ??
        (mode === "day-refill"
          ? (current?.contract ??
            soleAttestedContract(database, symbol, timeframe, day) ??
            UNATTESTED_CONTRACT)
          : UNATTESTED_CONTRACT);
      if (mode === "day-refill" && rowContract !== UNATTESTED_CONTRACT) {
        const replaced = replaceUnattestedTwins(
          database, symbol, timeframe, day, stampsFor(label),
        );
        if (replaced > 0) {
          console.error(
            `[ingest] UNATTESTED BARS REPLACED for ${symbol} ${timeframe} ${label}: ${replaced} bar(s) with ` +
              `no contract label deleted, each superseded by a ${rowContract} bar at the same timestamp`,
          );
        }
      }
      let front = current?.contract ?? null;
      // A fetch is NT8's answer for the day and always wins. A live bar claims
      // only an unclaimed day: its subscription can lag NT8's rollover table.
      // So does an unmerged fetch of a closed day: it names the bound contract, not the day's front.
      const decides =
        mode === "day-refill" && !(opts.unmerged === true && day.endUnix <= nowUnix);
      if (
        rowContract !== UNATTESTED_CONTRACT &&
        front !== rowContract &&
        (decides || front === null)
      ) {
        const outcome = assignFrontContract(
          database,
          symbol,
          day,
          rowContract,
          mode === "day-refill" ? "fetch" : "live",
          nowUnix,
          { config, calendar },
        );
        if (outcome.displaced.length > 0) {
          const was = outcome.displaced.join(",");
          console.error(
            `[ingest] FRONT CONTRACT MOVED for ${symbol} ${label}: ${was} → ${rowContract} ` +
              `(${mode === "day-refill" ? "NT8's answer on this fetch" : "live subscription"}); ` +
              `${outcome.hiddenRows} bar(s) under ${was} kept but no longer served`,
          );
        }
        if (outcome.hiddenUnattested > 0) {
          console.error(
            `[ingest] UNATTESTED BARS HIDDEN for ${symbol} ${label}: ${outcome.hiddenUnattested} bar(s) ` +
              `with no contract label stopped being served now that the day's front is ${rowContract}; ` +
              `kept, not deleted — re-fetch those timeframes to replace them`,
          );
        }
        front = rowContract;
      }
      rowContractByDay.set(label, rowContract);
      const isFront = front === null || front === rowContract;
      frontByDay.set(label, isFront ? 1 : 0);
      if (!isFront) {
        const fresh = recordContractEvent(database, {
          symbol,
          sessionDay: label,
          kind: "off_front",
          from: front ?? UNATTESTED_CONTRACT,
          to: rowContract,
          ts: nowUnix,
          count,
          detail: `${timeframe} ${mode === "append" ? "live" : "fetch"}`,
        });
        if (fresh) {
          console.error(
            `[ingest] OFF-FRONT BARS for ${symbol} ${timeframe} ${label}: ${count} bar(s) arrived under ` +
              `${rowContract || "no contract"} but the day's front contract is ${front} — stored, not served` +
              (mode === "append"
                ? " (is the live subscription still bound to the old contract?)"
                : ""),
          );
        }
      }
    }

    // Off-grid rows are structural extras (partial-bucket leftovers,
    // mis-stamps). Canonical rows are never deleted, so a truncated or
    // stamp-disjoint fetch can't destroy real bars. In-progress days are
    // never touched: a lagging refill must not erase newer live bars.
    if (mode === "day-refill") {
      for (const label of perDayCount.keys()) {
        const range = sessionDayRange(label, config.session, calendar);
        const day: SessionDay = { label, ...range };
        if (range.endUnix > nowUnix) continue; // in-progress: never delete
        // Close time unknown, so the day's true grid is too. Purging against
        // the template close would delete the genuine early-close stub bar.
        // Converges once a close time is recorded.
        const calEntry = calendar.get(label);
        if (calEntry?.kind === "modified" && !calEntry.closeTime) {
          continue;
        }
        const expectedSet = expectedRawGrid(day, timeframe, config.session, calendar);
        closedDayGrid.set(label, expectedSet);
        const removed = purgeOffGridRawRows(
          database,
          symbol,
          timeframe,
          day,
          expectedSet,
          nowUnix,
          rowContractByDay.get(label) ?? UNATTESTED_CONTRACT,
        );
        if (removed > 0) {
          console.error(
            `[ingest] day-refill ${symbol} ${timeframe} ${label}: removed ${removed} off-grid row(s)`,
          );
        }
      }
    }

    for (const { candle: c, sessionDayLabel } of inSession) {
      const grid = closedDayGrid.get(sessionDayLabel);
      if (grid && !grid.has(c.timestamp)) {
        dropped++;
        console.error(
          `[ingest] dropping off-grid bar for ${symbol} ${timeframe} at unix=${c.timestamp} — closed day ${sessionDayLabel} converges to its expected grid`,
        );
        continue;
      }
      insertStmt.run(
        symbol, timeframe, c.timestamp, c.open, c.high, c.low, c.close, c.volume, priceBasis,
        rowContractByDay.get(sessionDayLabel) ?? UNATTESTED_CONTRACT,
        frontByDay.get(sessionDayLabel) ?? 1,
      );
      inserted++;
    }

    // Only 15m fans out into the derived chain; other raw TFs are parallel
    // streams. Recomputed per day from scratch, so partial-bucket rows from
    // mid-session ingests can't accumulate.
    if (timeframe !== "15m") return;

    for (const label of perDayCount.keys()) {
      const range = sessionDayRange(label, config.session, calendar);
      const counts = recomputeDerivedForSessionDay(
        database, symbol, { label, ...range }, config, calendar, nowUnix,
      );
      for (const tf of DERIVED_TIMEFRAMES) aggregated[tf] += counts[tf];
    }
  });

  tx();

  // Re-stamping put each daily bar on a session-day; this proves it was the
  // RIGHT one. A bar filed against the wrong session cannot match that
  // session's own intraday open/high/low/close.
  let dailyMismatches: DailyReconcileResult[] = [];
  if (timeframe === "1d") {
    const results = normalizedDaily
      .map((b) => reconcileDailyAgainstIntraday(database, symbol, b.day, b.candle, nowUnix, priceBasis))
      .filter((r) => r.against !== null);
    dailyMismatches = reportDailyReconcile(symbol, results, "1d answer");
  }

  return {
    inserted,
    dropped,
    aggregated,
    ...(dailyMismatches.length > 0 && { dailyMismatches }),
  };
}

function reportDailyReconcile(
  symbol: string,
  results: readonly DailyReconcileResult[],
  trigger: string,
): DailyReconcileResult[] {
  const failed = results.filter((r) => r.mismatches.length > 0);
  if (failed.length > 0) {
    const head = failed.slice(0, 3).map(describeReconcileMismatch).join("; ");
    const more = failed.length > 3 ? ` …and ${failed.length - 3} more` : "";
    console.error(
      `[ingest] 1d RECONCILE FAILED for ${symbol} (on the ${trigger}): ${failed.length}/${results.length} day(s) disagree with their cached intraday bars — ${head}${more}. ` +
        `Either the daily stream is filed against the wrong sessions (NT8 stamp convention, or session-days that do not match NT8's trading hours) or a different contract, or NT8's intraday answer for those days is missing bars; get_candles flags the intraday side.`,
    );
  } else if (results.length > 0) {
    console.error(
      `[ingest] 1d reconciled clean for ${symbol} (on the ${trigger}): ${results.length} day(s) match their cached intraday open/high/low`,
    );
  }
  return failed;
}

/**
 * The single owner of historical-candle persistence. Runs on every
 * candles_response, including ones whose request already timed out — a late
 * response still lands in the cache, so the next query sees those days
 * complete instead of refetching from zero.
 */
export function createCandlesResponseHandler(database: Database = db) {
  return (msg: CandlesResponseMessage, request?: SentRequest): void => {
    // Real-data-only cache: reject sim-feed bars before they reach SQLite.
    if (isSimulatedFeed(msg.dataSource)) {
      console.error(
        `[ingest] REJECTED ${msg.candles.length} candle(s) for ${msg.symbol} ${msg.timeframe} — served by the Simulated Data Feed (synthetic; never cached)`,
      );
      return;
    }
    try {
      // DoNotMerge or no table: NT8 did not merge, every bar is msg.contract's.
      // Otherwise the roll dates it merged across attribute each session-day.
      // Table unreadable (null/absent): unattested; the day keeps its label.
      const table = msg.rollovers ?? undefined;
      const notMerged =
        msg.mergePolicy === "DoNotMerge" || (table !== undefined && table.length === 0);
      const windows = notMerged ? [] : windowsFromResponse(table, msg.symbol);
      const bound = canonicalContract(msg.contract);

      // Newest, not first: days iterate ascending and the oldest is expected
      // to mismatch, so a first-hit latch would hide a divergence on TODAY.
      let newestMismatch: { label: string; fromTable: string } | null = null;
      const result = ingestCandles(
        msg.symbol,
        msg.timeframe as Timeframe,
        msg.candles,
        database,
        {
          mode: "day-refill",
          priceBasis: msg.priceBasis,
          unmerged: notMerged,
          contractForDay: (label) => {
            if (notMerged) return bound;
            const fromTable = contractForLabel(windows, msg.symbol, label);
            // Delivery month, not bytes: renderings differ per install.
            if (
              fromTable !== null &&
              msg.contract !== undefined &&
              !sameContract(msg.contract, fromTable)
            ) {
              newestMismatch = { label, fromTable };
            }
            return fromTable;
          },
        },
      );
      if (newestMismatch !== null) {
        const { label, fromTable } = newestMismatch;
        console.error(
          `[ingest] contract cross-check for ${msg.symbol} ${label}: rollover table says ${fromTable}, AddOn bound ${msg.contract} — expected for days outside the current window; investigate if this names TODAY`,
        );
        // On the current session this predicts an off-front live stream, so it
        // becomes an event the tools show, not only a log line.
        const config = getInstrumentConfig(msg.symbol);
        const nowUnix = Math.floor(Date.now() / 1000);
        const current = sessionDayAtOrBefore(
          nowUnix, config.session, loadCalendar(database, config.session.name),
        );
        if (current?.label === label) {
          const fresh = recordContractEvent(database, {
            symbol: msg.symbol,
            sessionDay: label,
            kind: "bound_mismatch",
            from: fromTable,
            to: bound ?? String(msg.contract),
            ts: nowUnix,
            count: 1,
            detail: `${msg.timeframe} fetch`,
          });
          if (fresh) {
            console.error(
              `[ingest] BOUND CONTRACT MISMATCH for ${msg.symbol} ${label} (the current session): ` +
                `rollover table says ${fromTable}, AddOn bound ${msg.contract} — a live stream resolved ` +
                `the same way is off-front; check live_feed_status and re-subscribe`,
            );
          }
        }
      }
      console.error(
        `[ingest] candles_response ${msg.symbol} ${msg.timeframe}: inserted=${result.inserted} dropped=${result.dropped} agg=${JSON.stringify(result.aggregated)}`,
      );
      recordAnswer(database, msg, request);
    } catch (err) {
      const m = err instanceof Error ? err.message : String(err);
      console.error(
        `[ingest] candles_response ingest failed for ${msg.symbol} ${msg.timeframe}: ${m}`,
      );
    }
  };
}

function recordAnswer(
  database: Database,
  msg: CandlesResponseMessage,
  request: SentRequest | undefined,
): void {
  const { from, to } = request?.payload ?? {};
  if (request?.type !== "request_candles" || typeof from !== "number" || typeof to !== "number") {
    return;
  }
  // With no data provider connected NT8 answers from its local files alone, so
  // an empty day in that answer says nothing about the market.
  if ((msg.dataSource ?? "").trim() === "") return;
  const answeredAt = Math.floor(Date.now() / 1000);
  let labels: string[];
  try {
    labels = recordAnsweredDays(database, {
      symbol: msg.symbol,
      timeframe: msg.timeframe as Timeframe,
      from,
      to,
      answeredAt,
      dataSource: msg.dataSource,
    });
  } catch (err) {
    const m = err instanceof Error ? err.message : String(err);
    console.error(`[ingest] day record for ${msg.symbol} ${msg.timeframe} not written: ${m}`);
    return;
  }
  if (labels.length === 0 || msg.timeframe === "1d") return;
  try {
    const config = getInstrumentConfig(msg.symbol);
    const calendar = loadCalendar(database, config.session.name);
    const days = labels.map((label) => ({ label, ...sessionDayRange(label, config.session, calendar) }));
    reportDailyReconcile(
      msg.symbol,
      reconcileAnsweredIntraday(database, msg.symbol, msg.timeframe as Timeframe, days, answeredAt),
      `${msg.timeframe} answer`,
    );
  } catch (err) {
    const m = err instanceof Error ? err.message : String(err);
    console.error(`[ingest] 1d check for ${msg.symbol} ${msg.timeframe} not run: ${m}`);
  }
}

export function registerCandlesResponseHandler(): void {
  onMessage("candles_response", createCandlesResponseHandler());
}

/** Live counterpart of createCandlesResponseHandler, over an injectable DB. */
export function createBarCloseHandler(database: Database = db) {
  return (msg: BarCloseMessage): void => {
    // Same quarantine as the historical path.
    if (isSimulatedFeed(msg.dataSource)) {
      console.error(
        `[ingest] REJECTED live bar for ${msg.symbol} ${msg.timeframe} — served by the Simulated Data Feed (synthetic; never cached)`,
      );
      return;
    }
    try {
      // A bar_close is the subscribed instrument's own trade (even a `backfill`
      // catch-up): its own report labels it, never a window.
      const contract = canonicalContract(msg.contract);
      const result = ingestCandles(
        msg.symbol,
        msg.timeframe as Timeframe,
        [msg.candle],
        database,
        { priceBasis: msg.priceBasis, contractForDay: () => contract },
      );
      console.error(
        `[ingest] bar_close ${msg.symbol} ${msg.timeframe}: inserted=${result.inserted} agg=${JSON.stringify(result.aggregated)}`,
      );
    } catch (err) {
      const m = err instanceof Error ? err.message : String(err);
      console.error(`[ingest] bar_close ingest failed for ${msg.symbol} ${msg.timeframe}: ${m}`);
    }
  };
}

export function registerLiveIngestHandler(): void {
  onMessage("bar_close", createBarCloseHandler());
}
