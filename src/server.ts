import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { startBridge, stopBridge } from "./bridge/index.js";
import { consumerHub } from "./bridge/consumer.js";
import { getExecutionService } from "./execution/service.js";
import {
  registerCandlesResponseHandler,
  registerLiveIngestHandler,
} from "./bridge/ingest.js";
import { registerCalendarSyncOnHello } from "./bridge/calendar-sync.js";
import { registerInstrumentSyncOnHello } from "./bridge/instruments.js";
import { startClientRequestDispatch } from "./bridge/client-requests.js";

// The companion-NinjaScript request seam. Public registers no kinds; a private
// bin claims its own after startRuntime(). Re-exported here so private code has
// one import surface (this file) rather than reaching into bridge/ directly.
export {
  registerClientRequestHandler,
  type ClientRequestHandler,
} from "./bridge/client-requests.js";
// Private tools call ensureInstrument before using a symbol that may not be built in.
export { ensureInstrument, type InstrumentReady } from "./bridge/instruments.js";
export { registerInstrumentOverride, type InstrumentOverride } from "./core/instruments/catalog.js";

import { registerGetCandles } from "./tools/get-candles.js";
import { registerResolveSessionDays } from "./tools/resolve-session-days.js";
import { registerPrefetchTools } from "./tools/prefetch-candles.js";
import { registerTickTools } from "./tools/prefetch-ticks.js";
import { prefetchManager } from "./prefetch-instance.js";
import { tickFetchManager } from "./tick-fetch-instance.js";
import { registerDraw } from "./tools/draw.js";
import { registerClearDrawings } from "./tools/clear-drawings.js";
import { registerListOpenCharts } from "./tools/list-open-charts.js";
import { registerNavigateChart } from "./tools/navigate-chart.js";
import { registerGetDrawings } from "./tools/read-drawings.js";
import { registerListChartIndicators } from "./tools/list-chart-indicators.js";
import { registerReadIndicatorValues } from "./tools/read-indicator-values.js";
import { registerSetIndicatorParams } from "./tools/set-indicator-params.js";
import { registerConnectFeed } from "./tools/connect-feed.js";
import {
  registerSubscribeLiveBars,
  registerUnsubscribeLiveBars,
  registerLiveFeedStatus,
} from "./tools/live-feed.js";
import {
  registerGetPositions,
  registerSubscribeLivePositions,
  registerUnsubscribeLivePositions,
} from "./tools/positions.js";
import { getLiveFeedRuntime, startLiveFeedRuntime } from "./live/runtime.js";
import { registerGetTrades, registerSyncTrades } from "./tools/get-trades.js";
import { registerPlaceOrder } from "./tools/place-order.js";
import { registerPlaceOco } from "./tools/place-oco.js";
import { registerChangeOrder } from "./tools/change-order.js";
import { registerCancelOrder } from "./tools/cancel-order.js";
import { registerCancelAll } from "./tools/cancel-all.js";
import { registerFlatten } from "./tools/flatten.js";
import {
  isTradingRegistrationEnabled,
  isRiskReducingRegistrationEnabled,
} from "./execution/config.js";
import { STDIO_SESSION, type SessionContext } from "./tools/session.js";
import { envSetting } from "./core/env-local.js";

export { createSession, STDIO_SESSION, type SessionContext } from "./tools/session.js";

// The composition seam. A private bin (src/private/) imports these to boot the
// whole public surface with one call each, then registers its own tools on top.
// Public code never imports from src/private/ — the dependency is one-way.

const RISK_ADDING_TOOLS = ["place_order", "place_oco", "change_order"];
const RISK_REDUCING_TOOLS = ["cancel_order", "cancel_all", "flatten"];
const TICK_TOOLS = [
  "prefetch_ticks",
  "prefetch_ticks_status",
  "prefetch_ticks_cancel",
  "tick_lake_status",
  "tick_lake_show",
  "tick_fetch_probe",
];

export const TOOLSETS = ["core", "live-feeds"] as const;
export type Toolset = (typeof TOOLSETS)[number];

/** Unknown names serve everything: a typo must not hide tools or take down flatten/cancel_all. */
export function resolveToolsets(raw: string | undefined): { toolsets: Set<Toolset>; unknown: string[] } {
  const names = (raw ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  const known = TOOLSETS as readonly string[];
  const unknown = names.filter((n) => n !== "all" && !known.includes(n));
  if (names.length === 0 || names.includes("all") || unknown.length > 0) {
    return { toolsets: new Set<Toolset>(TOOLSETS), unknown };
  }
  return { toolsets: new Set<Toolset>(["core", ...(names as Toolset[])]), unknown };
}

export function announceToolsets(raw: string | undefined, log: (line: string) => void = console.error): Set<Toolset> {
  const { toolsets, unknown } = resolveToolsets(raw);
  const hidden = TOOLSETS.filter((t) => !toolsets.has(t));
  if (unknown.length > 0) {
    const names = unknown.map((n) => `"${n}"`).join(", ");
    log(
      `[server] WARNING NT_TOOLSETS="${raw}": unknown toolset ${names} (valid: ${TOOLSETS.join(", ")}, all) — serving all tools`,
    );
  } else {
    log(
      hidden.length === 0
        ? "[server] toolsets: all"
        : `[server] toolsets: ${[...toolsets].join(", ")} (NT_TOOLSETS leaves out: ${hidden.join(", ")})`,
    );
  }
  return toolsets;
}

let processChoice: Set<Toolset> | undefined;

/** Cached so every conversation gets the surface the startup log names. */
export function processToolsets(log: (line: string) => void = console.error): Set<Toolset> {
  processChoice ??= announceToolsets(envSetting("NT_TOOLSETS"), log);
  return processChoice;
}

/** Logged once by the bin, since a hub composes per session; pass registerGenericTools' `except`. */
export function announceToolGating(
  except: string[] = [],
  log: (line: string) => void = console.error,
): void {
  const skip = new Set(except);
  if (!RISK_ADDING_TOOLS.some((n) => skip.has(n))) {
    log(
      isTradingRegistrationEnabled()
        ? "[server] trading enabled + account allow-listed — place_order/place_oco/change_order tools registered"
        : "[server] place_order/place_oco/change_order NOT registered (needs NT_TRADING_ENABLED=1 AND an allow-listed account)",
    );
  }
  if (!RISK_REDUCING_TOOLS.some((n) => skip.has(n))) {
    log(
      isRiskReducingRegistrationEnabled()
        ? "[server] accounts allow-listed — cancel_order/cancel_all/flatten tools registered"
        : "[server] no accounts allow-listed — cancel_order/cancel_all/flatten tools NOT registered",
    );
  }
}

/**
 * Every generic tool — the full public surface minus list_sessions, which the
 * hub registers.
 *
 * `except` skips the stock registration for the named tools so a private bin
 * can register its own replacement under the same name (the MCP SDK rejects
 * duplicate tool names, so skip-then-register is the override mechanism).
 * Note: the three prefetch_* tools share one registration — excluding any of
 * them excludes all three. The same holds for the tick tools.
 */
export function registerGenericTools(
  server: McpServer,
  opts: { except?: string[]; session?: SessionContext; toolsets?: ReadonlySet<Toolset> } = {},
): void {
  const skip = new Set(opts.except ?? []);
  const session = opts.session ?? STDIO_SESSION;
  const toolsets = opts.toolsets ?? processToolsets();
  const unless = (names: string[], register: () => void, toolset: Toolset = "core"): void => {
    if (!toolsets.has(toolset) || names.some((n) => skip.has(n))) return;
    register();
  };
  unless(["get_candles"], () => registerGetCandles(server));
  unless(["resolve_session_days"], () => registerResolveSessionDays(server));
  unless(["prefetch_candles", "prefetch_status", "prefetch_cancel"], () =>
    registerPrefetchTools(server, session),
  );
  unless(TICK_TOOLS, () => registerTickTools(server, session));
  unless(["draw"], () => registerDraw(server, session));
  unless(["clear_drawings"], () => registerClearDrawings(server, session));
  unless(["list_open_charts"], () => registerListOpenCharts(server));
  unless(["navigate_chart"], () => registerNavigateChart(server));
  unless(["get_drawings"], () => registerGetDrawings(server));
  unless(["list_chart_indicators"], () => registerListChartIndicators(server));
  unless(["read_indicator_values"], () => registerReadIndicatorValues(server));
  // Chart configuration, not orders, so not behind the trading gate.
  unless(["set_indicator_params"], () => registerSetIndicatorParams(server));
  unless(["get_positions"], () => registerGetPositions(server));
  unless(["connect_feed"], () => registerConnectFeed(server));
  unless(["subscribe_live_bars"], () => registerSubscribeLiveBars(server, session), "live-feeds");
  unless(["unsubscribe_live_bars"], () => registerUnsubscribeLiveBars(server, session), "live-feeds");
  unless(["live_feed_status"], () => registerLiveFeedStatus(server), "live-feeds");
  unless(["subscribe_live_positions"], () => registerSubscribeLivePositions(server), "live-feeds");
  unless(["unsubscribe_live_positions"], () => registerUnsubscribeLivePositions(server), "live-feeds");
  unless(["get_trades"], () => registerGetTrades(server));
  unless(["sync_trades"], () => registerSyncTrades(server));
  // Risk-ADDING write tools — registered ONLY when trading is enabled at
  // startup; when off they are absent entirely (capability removal, not a
  // prompt gate). Re-enabling requires a restart.
  unless(RISK_ADDING_TOOLS, () => {
    if (isTradingRegistrationEnabled()) {
      registerPlaceOrder(server, session);
      registerPlaceOco(server, session);
      registerChangeOrder(server, session);
    }
  });
  // Risk-REDUCING write tools — registered whenever any account is allow-listed,
  // independent of the enabled switch, so orders stay manageable across a
  // kill-switch restart. Empty allow-list registers zero write tools.
  unless(RISK_REDUCING_TOOLS, () => {
    if (isRiskReducingRegistrationEnabled()) {
      registerCancelOrder(server, session);
      registerCancelAll(server, session);
      registerFlatten(server, session);
    }
  });
}

/** NT8 bridge + live/candles ingest + calendar sync. Run exactly one process. */
export async function startRuntime(): Promise<void> {
  await startBridge();
  // server.ts is the seam: bridge/ stays import-free of execution/.
  consumerHub.bindExecution(getExecutionService());
  // Ingest must register before the live runtime: bar_close persists to the
  // cache before the feed bus publishes (read-your-writes for /feed).
  registerLiveIngestHandler();
  registerCandlesResponseHandler();
  registerCalendarSyncOnHello();
  registerInstrumentSyncOnHello();
  // Registered unconditionally: the dispatcher owns no kinds of its own, so on
  // a stock public build it simply answers every client_request with ok:false
  // instead of leaving a companion indicator waiting out its timeout.
  startClientRequestDispatch();
  startLiveFeedRuntime();
}

export function fetchJobRunning(): boolean {
  return tickFetchManager.activity() !== null || prefetchManager.hasRunningJob();
}

/** A tick job is ended only by a forced stop. */
export function shutdownRefusal(): string | null {
  return tickFetchManager.activity();
}

export async function stopRuntime(): Promise<void> {
  await stopBridge();
}

/** Never touches working orders: a stale subscription is a leak, a stale order is a position. */
export async function endSession(session: SessionContext): Promise<void> {
  await getLiveFeedRuntime()?.registry.releaseAllForSource(session.source);
}
