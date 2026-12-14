import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Database } from "better-sqlite3";
import defaultDb from "../db/connection.js";
import { ensureInstrument, type InstrumentReady } from "../bridge/instruments.js";
import { RAW_TIMEFRAMES, SUPPORTED_SYMBOLS } from "../core/constants.js";
import type { RawTimeframe } from "../core/types.js";
import { getInstrumentConfig } from "../core/sessions/registry.js";
import {
  SessionClosedError,
  sessionDayRange,
  sessionDaysOverlapping,
} from "../core/sessions/session-day.js";
import { loadCalendar } from "../core/sessions/calendar.js";
import type { PrefetchManager } from "../core/cache/prefetch.js";
import { prefetchManager as defaultManager } from "../prefetch-instance.js";
import { errorResult, jsonResult, type ToolResult } from "./result.js";
import { STDIO_SESSION, type SessionContext } from "./session.js";

// prefetch_candles / prefetch_status / prefetch_cancel — background,
// resumable batch ingestion. The tool call returns a job plan instantly;
// the fetch runs in-process, one NT8 request at a time, each day verified
// against the cache after its response.

export interface PrefetchStartArgs {
  symbol: string;
  timeframe: RawTimeframe;
  start: string;
  end: string;
  refetch?: boolean;
}

export interface PrefetchToolDeps {
  manager: PrefetchManager;
  db: Database;
  owner?: string;
  ensureInstrument?: (symbol: string) => Promise<InstrumentReady>;
}

export function createPrefetchToolHandlers(deps: PrefetchToolDeps) {
  const start = async ({ symbol, timeframe, start, end, refetch }: PrefetchStartArgs): Promise<ToolResult> => {
    const ready = await (deps.ensureInstrument ?? ensureInstrument)(symbol);
    if (!ready.ok) return errorResult(ready.error);

    const config = getInstrumentConfig(symbol);
    const calendar = loadCalendar(deps.db, config.session.name);
    let startTs: number;
    let endTs: number;
    try {
      startTs = sessionDayRange(start, config.session, calendar).startUnix;
      endTs = sessionDayRange(end, config.session, calendar).endUnix;
    } catch (e) {
      if (e instanceof SessionClosedError) {
        return errorResult(
          `"${e.label}" is a market holiday${e.description ? ` (${e.description})` : ""} — no session that day. Pick an adjacent trading day (resolve_session_days shows the nearest ones).`,
        );
      }
      const m = e instanceof Error ? e.message : String(e);
      return errorResult(
        `Invalid session-day for ${symbol}: ${m}. A prefetch is a bounded batch — resolve the range with resolve_session_days first and use real session-day labels.`,
      );
    }
    if (startTs >= endTs) {
      return errorResult(`start session-day ${start} is not before end session-day ${end}`);
    }

    // Closed holidays vanish; early-close days carry adjusted geometry.
    const days = sessionDaysOverlapping(startTs, endTs, config.session, calendar);
    const res = deps.manager.startJob({
      symbol,
      rawTimeframe: timeframe,
      days,
      template: config.session,
      ...(deps.owner !== undefined ? { owner: deps.owner } : {}),
      ...(refetch === true && { refetch: true }),
    });
    if ("error" in res) return errorResult(res.error);
    return jsonResult({
      ...res.job,
      hint: `Background job started — poll prefetch_status { jobId: "${res.job.jobId}" } for progress; per-day failures are listed there. The job does not survive a server restart, but the cache does: re-issue the same prefetch to resume.`,
    });
  };

  const status = async ({ jobId }: { jobId?: string }): Promise<ToolResult> => {
    if (jobId === undefined) return jsonResult(deps.manager.status());
    const res = deps.manager.status(jobId);
    if ("error" in res) return errorResult(res.error);
    return jsonResult(res.job);
  };

  const cancel = async ({ jobId, force }: { jobId: string; force?: boolean }): Promise<ToolResult> => {
    const res = deps.manager.cancel(jobId, { by: deps.owner, force });
    if ("error" in res) return errorResult(res.error);
    return jsonResult(res.job);
  };

  return { start, status, cancel };
}

export function registerPrefetchTools(server: McpServer, session: SessionContext = STDIO_SESSION): void {
  const handlers = createPrefetchToolHandlers({
    manager: defaultManager,
    db: defaultDb,
    owner: session.source,
  });

  server.tool(
    "prefetch_candles",
    "Start a BACKGROUND batch download of candle history into the local cache and return instantly with a job plan ({jobId, daysTotal, alreadyComplete, expectedBarsToFetch}). Use this instead of big synchronous get_candles pulls — the fetch runs one session-day at a time inside the server (kind to NT8), every day is verified against the cache after its response, and failures are recorded per-day. Fills the RAW stream: '5m' feeds 5m; '15m' also rebuilds the derived 30m–8h TFs; '1d' fills one bar per session-day, batched 120 days per request. Already-complete days are skipped, so re-issuing the same range resumes after a crash or restart. A prefetch is a bounded batch: resolve and confirm the range with resolve_session_days BEFORE starting. Poll prefetch_status for progress; read the data afterwards with get_candles (instant once cached).",
    {
      symbol: z
        .string()
        .describe(`Futures symbol (${SUPPORTED_SYMBOLS.join(", ")})`),
      timeframe: z
        .enum(RAW_TIMEFRAMES as unknown as [RawTimeframe, ...RawTimeframe[]])
        .describe(
          "RAW timeframe to ingest. '15m' also rebuilds the derived 30m/1h/2h/4h/8h aggregates; '1s', '5s', '15s', '1m', '5m' and '1d' are their own parallel streams. The sub-minute TFs are tick-derived and dense (~5,520 bars/day at 15s, ~16,560 at 5s, up to ~82,800 at 1s) — expect slow per-day fetches and large cache growth; this background job is the only sane transport for them, and second-granularity history is SHALLOW provider-side, so old ranges may simply return nothing. '1d' is one bar per session-day and is fetched in batches of 120 days per request, so even multi-year daily history is a handful of round-trips.",
        ),
      start: z
        .string()
        .describe("Start session-day (YYYY-MM-DD, close-date convention, same as get_candles)."),
      end: z.string().describe("End session-day (YYYY-MM-DD), inclusive."),
      refetch: z
        .boolean()
        .optional()
        .describe(
          "Fetch every day again, even complete ones or ones flagged after NinjaTrader already answered (imported days excepted).",
        ),
    },
    handlers.start,
  );

  server.tool(
    "prefetch_status",
    "Progress and outcome of background prefetch jobs. With jobId: that job's snapshot — state (running / completed / completed_with_failures / cancelled), per-day counts, currentDay, etaSecs, the exact per-day failures with reasons, and contractNotes when a fetched day's front contract moved or bars arrived under another contract (read them: a moved front means the day's prices changed contract). Without jobId: all recent jobs, newest first, from every conversation attached to this hub (owner says whose) — call this after a batch to confirm NOTHING failed silently. Background days are served round-robin across conversations, one NT8 request at a time. Jobs live in server memory; if the server restarted, re-issue prefetch_candles (already-cached days are skipped).",
    {
      jobId: z.string().optional().describe("Job id from prefetch_candles. Omit to list recent jobs."),
    },
    handlers.status,
  );

  server.tool(
    "prefetch_cancel",
    "Cancel a running prefetch job. The in-flight day is allowed to finish (its data still heals the cache); remaining days are skipped and reported as cancelled in prefetch_status. Another conversation's job is refused unless force:true.",
    {
      jobId: z.string().describe("Job id from prefetch_candles."),
      force: z.boolean().optional().describe("Also cancel a job another conversation started"),
    },
    handlers.cancel,
  );
}
