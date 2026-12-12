import { getInstrumentConfig } from "../core/sessions/registry.js";
import { tradingHoursFields } from "../core/sessions/nt8-hours.js";
import type { SessionTemplate } from "../core/sessions/types.js";
import { isInboundType } from "../bridge/protocol.js";
import type { LossCause } from "./recorder.js";
import type { LiveTimeframe } from "./registry.js";

/**
 * How far back one catch-up reaches per raw TF: seconds history is shallow
 * provider-side, and a long 1s outage would be a huge ask. Older holes belong
 * to get_candles' day-level fetch.
 */
export const HEAL_MAX_WINDOW_SECS: Record<LiveTimeframe, number> = {
  "1s": 30 * 60,
  "5s": 2 * 3600,
  "15s": 6 * 3600,
  "1m": 86400,
  "5m": 3 * 86400,
  "15m": 3 * 86400,
};

const HEAL_REQUEST_TIMEOUT_MS = 30_000;

export interface HealDeps {
  request: (
    type: string,
    payload: Record<string, unknown>,
    timeoutMs?: number,
  ) => Promise<unknown>;
  isConnected: () => boolean;
  nowUnix?: () => number;
}

// A new subscription is not a loss, but the bars before its seed still have to be asked for.
export type CatchUpCause = LossCause | "subscribe";

export interface CatchUpRequest {
  symbol: string;
  timeframe: LiveTimeframe;
  cause: CatchUpCause;
  sinceTs: number; // the last bar received before the loss
}

export interface HealResult {
  requested: boolean;
  reason?: string;
}

/**
 * One ask per loss, from the last bar received to now. The answer lands through
 * the normal candles_response ingest; losses during an ask fold into one follow-up.
 */
export class GapHealer {
  private readonly deps: HealDeps;
  private readonly inFlight = new Map<string, Promise<HealResult>>();
  private readonly queued = new Map<string, { req: CatchUpRequest; done: Promise<HealResult> }>();

  constructor(deps: HealDeps) {
    this.deps = deps;
  }

  healsInFlight(): number {
    return this.inFlight.size;
  }

  busy(symbol: string, timeframe: string): boolean {
    const key = `${symbol}:${timeframe}`;
    return this.inFlight.has(key) || this.queued.has(key);
  }

  /** Settles when the ask covering `req` has finished, even one it was folded into. */
  heal(req: CatchUpRequest): Promise<HealResult> {
    const key = `${req.symbol}:${req.timeframe}`;
    const running = this.inFlight.get(key);
    if (!running) return this.start(key, req);
    const queued = this.queued.get(key);
    if (queued) {
      queued.req.sinceTs = Math.min(queued.req.sinceTs, req.sinceTs);
      return queued.done;
    }
    const followUp = { ...req };
    const next = (): Promise<HealResult> => this.start(key, followUp);
    const done = running.then(next, next);
    this.queued.set(key, { req: followUp, done });
    return done;
  }

  private start(key: string, req: CatchUpRequest): Promise<HealResult> {
    if (this.queued.get(key)?.req === req) this.queued.delete(key);
    const asked: Promise<HealResult> = this.ask(key, req).then((r) => {
      if (!r.requested) console.error(`[live-heal] ${key} (${req.cause}) not asked: ${r.reason}`);
      return r;
    }).finally(() => {
      if (this.inFlight.get(key) === asked) this.inFlight.delete(key);
    });
    this.inFlight.set(key, asked);
    return asked;
  }

  private async ask(key: string, req: CatchUpRequest): Promise<HealResult> {
    if (!this.deps.isConnected()) {
      return { requested: false, reason: "bridge not connected" };
    }

    let template: SessionTemplate;
    try {
      template = getInstrumentConfig(req.symbol).session;
    } catch (err) {
      const m = err instanceof Error ? err.message : String(err);
      return { requested: false, reason: m };
    }

    const now = this.deps.nowUnix
      ? this.deps.nowUnix()
      : Math.floor(Date.now() / 1000);
    const from = Math.max(req.sinceTs, now - HEAL_MAX_WINDOW_SECS[req.timeframe]);
    if (from > req.sinceTs) {
      console.error(
        `[live-heal] ${key}: the last bar received (${req.sinceTs}) is past this timeframe's reach — asking from ${from}; get_candles fills anything older`,
      );
    }

    try {
      const reply = await this.deps.request(
        "request_candles",
        {
          symbol: req.symbol,
          timeframe: req.timeframe,
          from,
          to: now,
          ...tradingHoursFields(template),
        },
        HEAL_REQUEST_TIMEOUT_MS,
      );
      const answer = isInboundType(reply, "candles_response") ? reply : null;
      console.error(
        `[live-heal] ${key} (${req.cause}): asked NT8 for [${from}..${now}], ${answer ? answer.candles.length : "?"} bar(s) back`,
      );
      if (answer && (answer.dataSource ?? "").trim() === "") {
        console.error(
          `[live-heal] ${key}: answered with no data provider connected (NT8's local files only); the next feed reconnect asks again`,
        );
      }
      return { requested: true };
    } catch (err) {
      const m = err instanceof Error ? err.message : String(err);
      return { requested: false, reason: m };
    }
  }
}
