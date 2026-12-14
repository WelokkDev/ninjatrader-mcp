import { join } from "path";
import type { Database } from "better-sqlite3";
import defaultDb from "../db/connection.js";
import {
  isConnected as bridgeIsConnected,
  onMessage,
  request as bridgeRequest,
} from "../bridge/index.js";
import { getInstrumentConfig } from "../core/sessions/registry.js";
import { ensureInstrument, type InstrumentReady } from "../bridge/instruments.js";
import { loadCalendar } from "../core/sessions/calendar.js";
import { ensureCached } from "../core/cache/fill.js";
import { isValidCandle } from "../bridge/ingest.js";
import type { EnsureBarsSummary, ResolutionSummary } from "../bridge/consumer.js";
import { silentRebuildWarning, staleZoneError } from "../bridge/caps.js";
import { isInboundType } from "../bridge/protocol.js";
import type {
  BarCloseMessage,
  BarsRebuiltMessage,
  HelloMessage,
  PositionEventMessage,
  PositionSyncMessage,
  SubscribeAckMessage,
} from "../bridge/protocol.js";
import { LiveSubscriptionRegistry, type EnsureResult, type LiveTimeframe } from "./registry.js";
import { LiveBarRecorder } from "./recorder.js";
import { GapHealer, type CatchUpCause } from "./heal.js";
import { Bus, LiveFeedBus, type LiveBarEvent } from "./bus.js";
import { PositionFeed, type PositionBroadcast } from "./positions.js";
import { consumerHub } from "../bridge/consumer.js";

export interface LiveFeedRuntimeDeps {
  db: Database;
  request: (
    type: string,
    payload: Record<string, unknown>,
    timeoutMs?: number,
  ) => Promise<unknown>;
  isConnected: () => boolean;
  nowUnix?: () => number;
  nowMs?: () => number;
  recorderDir?: string;
  onWarn?: (msg: string) => void;
  ensureInstrument?: (symbol: string) => Promise<InstrumentReady>;
}

export interface LiveFeedRuntime {
  registry: LiveSubscriptionRegistry;
  recorder: LiveBarRecorder;
  healer: GapHealer;
  bus: LiveFeedBus;
  positions: PositionFeed;
  positionBus: Bus<PositionBroadcast>;
  handleBarClose(msg: BarCloseMessage): void;
  handleBarsRebuilt(msg: BarsRebuiltMessage): void;
  handleSubscribeAck(msg: SubscribeAckMessage): void;
  handlePositionSync(msg: PositionSyncMessage): void;
  handlePositionEvent(msg: PositionEventMessage): void;
  handleHello(msg: HelloMessage): Promise<void>;
  /** registry.ensure, plus an ask for the bars a new upstream subscription will not send. */
  ensure(symbol: string, timeframe: LiveTimeframe, source: string): Promise<EnsureResult>;
  /** /feed ensure_bars: fill cache gaps at a raw TF (get_candles fill path). */
  ensureBars(
    symbol: string,
    timeframe: LiveTimeframe,
    fromUnix: number,
    toUnix: number,
  ): Promise<EnsureBarsSummary>;
}

export function createLiveFeedRuntime(deps: LiveFeedRuntimeDeps): LiveFeedRuntime {
  const warn = deps.onWarn ?? ((m: string): void => console.error(m));
  const nowUnix = deps.nowUnix ?? ((): number => Math.floor(Date.now() / 1000));

  const ensureKnown = deps.ensureInstrument ?? ensureInstrument;
  const registry = new LiveSubscriptionRegistry({
    db: deps.db,
    request: deps.request,
    isConnected: deps.isConnected,
    nowUnix: deps.nowUnix,
    ensureInstrument: ensureKnown,
  });
  const healer = new GapHealer({
    request: deps.request,
    isConnected: deps.isConnected,
    nowUnix: deps.nowUnix,
  });
  const bus = new LiveFeedBus();

  // A stream's bars wait here while its catch-up is out, so a consumer that reads
  // the cache on each bar finds the caught-up bars before it moves past them.
  const held = new Map<string, LiveBarEvent[]>();

  const release = (key: string): void => {
    const events = held.get(key);
    held.delete(key);
    events?.forEach((e, i) => bus.publish(i < events.length - 1 ? { ...e, backfill: true } : e));
  };

  const hold = (key: string): void => {
    if (!held.has(key)) held.set(key, []);
  };

  const catchUp = (
    symbol: string,
    timeframe: LiveTimeframe,
    cause: CatchUpCause,
    sinceTs: number | null,
  ): void => {
    const key = `${symbol}:${timeframe}`;
    if (sinceTs === null) {
      console.error(`[live-feed] ${key} (${cause}): no bar received or cached to ask from; get_candles fills history`);
      if (!healer.busy(symbol, timeframe)) release(key);
      return;
    }
    hold(key);
    void healer.heal({ symbol, timeframe, cause, sinceTs }).finally(() => {
      if (!healer.busy(symbol, timeframe)) release(key);
    });
  };

  const recorder = new LiveBarRecorder({
    db: deps.db,
    dir: deps.recorderDir,
    nowMs: deps.nowMs,
    onSeqJump: (jump) => catchUp(jump.symbol, jump.timeframe, "seq_jump", jump.sinceTs),
  });
  const positionBus = new Bus<PositionBroadcast>();
  const positions = new PositionFeed({
    db: deps.db,
    request: deps.request,
    isConnected: deps.isConnected,
    nowUnix: deps.nowUnix,
    nowMs: deps.nowMs,
    diagnosticsDir: deps.recorderDir ?? join(process.cwd(), "data", "diagnostics"),
    onBroadcast: (b) => positionBus.publish(b),
  });

  registry.loadPersisted();
  positions.loadPersisted();
  // Live bar closes feed open-trade excursions and the freshest-price marks.
  bus.subscribe((e) => positions.noteBar(e));

  // Read before a subscribe or replay goes out: a bar arriving after it would move this past the hole.
  const lastBarOnHand = (symbol: string, timeframe: LiveTimeframe): number | null =>
    recorder.lastReceivedTs(symbol, timeframe) ?? newestCachedTs(deps.db, symbol, timeframe);

  const handleBarClose = (msg: BarCloseMessage): void => {
    // Same gate as cache ingest: a bar too corrupt for the cache never
    // reaches the recorder, the registry cursor, or a /feed bot.
    if (!isValidCandle(msg.candle)) {
      console.error(
        `[live-feed] dropping invalid bar_close for ${msg.symbol} ${msg.timeframe}: ${JSON.stringify(msg.candle)}`,
      );
      return;
    }
    recorder.record(msg);
    registry.noteBar(msg);
    const event: LiveBarEvent = {
      symbol: msg.symbol,
      timeframe: msg.timeframe,
      candle: msg.candle,
      ...(typeof msg.seq === "number" ? { seq: msg.seq } : {}),
      ...(msg.backfill ? { backfill: true } : {}),
      ...(msg.contract ? { contract: msg.contract } : {}),
      receivedAtMs: deps.nowMs ? deps.nowMs() : Date.now(),
    };
    const waiting = held.get(`${msg.symbol}:${msg.timeframe}`);
    if (waiting) waiting.push(event);
    else bus.publish(event);
  };

  const handleBarsRebuilt = (msg: BarsRebuiltMessage): void => {
    const key = `${msg.symbol}:${msg.timeframe}`;
    if (!registry.noteRebuilt(msg)) {
      console.error(`[live-feed] bars_rebuilt for ${key}, which is not subscribed here; ignored`);
      return;
    }
    if (msg.error) {
      console.error(
        `[live-feed] NT8 dropped ${key} after a ${msg.reason}: ${msg.error} — subscribing again or the next bridge reconnect restores it`,
      );
    }
    recorder.noteLoss(msg.symbol, msg.timeframe, msg.reason);
    const timeframe = msg.timeframe as LiveTimeframe;
    catchUp(msg.symbol, timeframe, msg.reason, lastBarOnHand(msg.symbol, timeframe));
  };

  const ensure = async (
    symbol: string,
    timeframe: LiveTimeframe,
    source: string,
  ): Promise<EnsureResult> => {
    const live = registry.list().some((s) => s.symbol === symbol && s.timeframe === timeframe && s.acked);
    const since = lastBarOnHand(symbol, timeframe);
    const res = await registry.ensure(symbol, timeframe, source);
    // A new subscription only sends bars that close after its seed.
    if (!live && res.ok) catchUp(symbol, timeframe, "subscribe", since);
    return res;
  };

  const handleSubscribeAck = (msg: SubscribeAckMessage): void => {
    registry.noteAck(msg);
  };

  const handleHello = async (msg: HelloMessage): Promise<void> => {
    const staleZone = staleZoneError(msg.caps, msg.timeZone);
    if (staleZone) warn(`[live-feed] bar requests will be refused until the AddOn is updated: ${staleZone}`);

    const silentRebuild = silentRebuildWarning(msg.caps);
    if (silentRebuild) warn(`[live-feed] ${silentRebuild}`);

    recorder.resetSeq();
    // Held from here but asked after the replay: a subscription the replay re-creates
    // only sends bars that close after its seed, and an ask sent now would end before it.
    const lost = registry.list().map(({ symbol, timeframe }) => {
      recorder.noteLoss(symbol, timeframe, "bridge_reconnect");
      hold(`${symbol}:${timeframe}`);
      return { symbol, timeframe, since: lastBarOnHand(symbol, timeframe) };
    });

    const replay = await registry.replayAll();
    if (replay.replayed + replay.failed > 0) {
      console.error(
        `[live-feed] hello replay: ${replay.replayed} re-subscribed, ${replay.failed} failed`,
      );
    }
    for (const s of lost) catchUp(s.symbol, s.timeframe, "bridge_reconnect", s.since);

    try {
      await positions.replay();
    } catch (err) {
      const m = err instanceof Error ? err.message : String(err);
      console.error(`[position-feed] hello replay failed: ${m}`);
    }
  };

  const handlePositionSync = (msg: PositionSyncMessage): void => {
    positions.handleSync(msg);
  };

  const handlePositionEvent = (msg: PositionEventMessage): void => {
    positions.handleEvent(msg);
  };

  const ensureBars = async (
    symbol: string,
    timeframe: LiveTimeframe,
    fromUnix: number,
    toUnix: number,
  ): Promise<EnsureBarsSummary> => {
    try {
      const ready = await ensureKnown(symbol);
      if (!ready.ok) throw new Error(ready.error);
      const config = getInstrumentConfig(symbol);
      const calendar = loadCalendar(deps.db, config.session.name);
      const res = await ensureCached(
        deps.db,
        symbol,
        fromUnix,
        toUnix,
        timeframe,
        config.session,
        { isConnected: deps.isConnected, request: deps.request },
        nowUnix(),
        calendar,
      );
      return {
        ok: res.windowsFailed === 0 && !res.bridgeDisconnected && !res.simFeedRejected,
        daysChecked: res.classifications.length,
        windowsFetched: res.windowsFetched,
        windowsFailed: res.windowsFailed,
        bridgeDisconnected: res.bridgeDisconnected,
        simFeedRejected: res.simFeedRejected,
        errors: res.errors.slice(0, 5), // bounded
      };
    } catch (err) {
      return {
        ok: false,
        daysChecked: 0,
        windowsFetched: 0,
        windowsFailed: 0,
        bridgeDisconnected: false,
        simFeedRejected: false,
        errors: [],
        error: err instanceof Error ? err.message : String(err),
      };
    }
  };

  return {
    registry,
    recorder,
    healer,
    bus,
    positions,
    positionBus,
    handleBarClose,
    handleBarsRebuilt,
    handleSubscribeAck,
    handlePositionSync,
    handlePositionEvent,
    handleHello,
    ensure,
    ensureBars,
  };
}

function newestCachedTs(db: Database, symbol: string, timeframe: LiveTimeframe): number | null {
  const row = db
    .prepare("SELECT MAX(timestamp) AS m FROM candles WHERE symbol = ? AND timeframe = ?")
    .get(symbol, timeframe) as { m: number | null };
  return row.m;
}

let runtime: LiveFeedRuntime | null = null;

/**
 * Production wiring. Idempotent. MUST run after registerLiveIngestHandler():
 * handlers fire in registration order and sqlite is synchronous, so bars are
 * queryable via get_candles before the bus publishes (read-your-writes).
 */
export function startLiveFeedRuntime(): LiveFeedRuntime {
  if (runtime) return runtime;
  runtime = createLiveFeedRuntime({
    db: defaultDb,
    // request throws synchronously when disconnected; wrapping makes it a rejection.
    request: async (type, payload, timeoutMs) => bridgeRequest(type, payload, timeoutMs),
    isConnected: bridgeIsConnected,
  });
  onMessage("bar_close", (m) => runtime!.handleBarClose(m));
  onMessage("bars_rebuilt", (m) => runtime!.handleBarsRebuilt(m));
  onMessage("subscribe_ack", (m) => runtime!.handleSubscribeAck(m));
  onMessage("position_sync", (m) => runtime!.handlePositionSync(m));
  onMessage("position_event", (m) => runtime!.handlePositionEvent(m));
  onMessage("hello", (m) => {
    void runtime!.handleHello(m).catch((err) => {
      console.error("[live-feed] hello handling failed:", err);
    });
  });
  consumerHub.bind(
    {
      ensure: (symbol, tf, source) => runtime!.ensure(symbol, tf, source),
      release: (symbol, tf, source) => runtime!.registry.release(symbol, tf, source),
      releaseAllForSource: (source) => runtime!.registry.releaseAllForSource(source),
      list: () => runtime!.registry.list(),
      ensureBars: (symbol, tf, fromUnix, toUnix) =>
        runtime!.ensureBars(symbol, tf, fromUnix, toUnix),
      resolveInstrument: (symbol) => resolveInstrumentViaBridge(bridgeRequest, symbol),
    },
    runtime.bus,
  );
  consumerHub.bindPositions(runtime.positionBus, {
    status: () => {
      const s = runtime!.positions.status();
      return { desired: s.desired, upstreamAcked: s.upstreamAcked, lastSyncAt: s.lastSyncAt };
    },
    snapshot: () => runtime!.positions.snapshotView(),
    pull: () => runtime!.positions.pull(),
  });
  return runtime;
}

const RESOLVE_TIMEOUT_MS = 20_000; // a cold miss scans NT8's instrument catalog

async function resolveInstrumentViaBridge(
  request: (
    type: string,
    payload: Record<string, unknown>,
    timeoutMs?: number,
  ) => Promise<unknown>,
  symbol: string,
): Promise<ResolutionSummary> {
  const reply = await request("resolve_instrument", { symbol }, RESOLVE_TIMEOUT_MS);
  if (!isInboundType(reply, "resolve_instrument_result")) {
    const t = reply && typeof reply === "object" ? (reply as { type?: unknown }).type : reply;
    throw new Error(`unexpected reply type: ${String(t)}`);
  }
  return {
    contract: reply.contract,
    source: reply.source,
    attested: reply.attested,
    tradable: reply.tradable,
  };
}

export function getLiveFeedRuntime(): LiveFeedRuntime | null {
  return runtime;
}
