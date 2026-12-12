import { appendFileSync, mkdirSync } from "fs";
import { join } from "path";
import type { Database } from "better-sqlite3";
import defaultDb from "../db/connection.js";
import { getInstrumentConfig } from "../core/sessions/registry.js";
import { loadCalendar } from "../core/sessions/calendar.js";
import { sessionDayContaining } from "../core/sessions/session-day.js";
import type { BarCloseMessage } from "../bridge/protocol.js";
import type { LiveTimeframe } from "./registry.js";

export interface RecordedBar {
  receivedAtMs: number;
  symbol: string;
  timeframe: string;
  timestamp: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  lagSeconds: number;
  seq?: number;
  backfill?: boolean;
}

// Evidence that bars were lost. A quiet market is never one: NT8 sends no bar
// for a bucket without trades.
export type LossCause = "seq_jump" | "bridge_reconnect" | "feed_reconnect" | "rollover";

export interface SeqJump {
  symbol: string;
  timeframe: LiveTimeframe;
  sinceTs: number; // the last bar received before the jump
}

export interface LiveStreamStatus {
  symbol: string;
  timeframe: string;
  count: number;
  lastReceivedTs: number | null;
  lastLagSeconds: number | null;
  dupCount: number;
  outOfOrderCount: number;
  gapCount: number;
  lastGapAt: number | null; // unix seconds of detection
  lastGapCause: LossCause | null;
  seqJumps: number;
}

export interface RecorderDeps {
  db?: Database;
  dir?: string;
  ringCapacity?: number;
  nowMs?: () => number;
  onSeqJump?: (jump: SeqJump) => void;
}

interface StreamState extends LiveStreamStatus {
  ring: RecordedBar[];
  lastSeq: number | null;
}

/**
 * Per-stream live-feed diagnostics: rings, dup/seq counters, loss counts,
 * JSONL named by session-day.
 */
export class LiveBarRecorder {
  private readonly db: Database;
  private readonly dir: string;
  private readonly cap: number;
  private readonly nowMs: () => number;
  private readonly onSeqJump?: (jump: SeqJump) => void;
  private readonly streams = new Map<string, StreamState>();
  private dirReady = false;

  constructor(deps: RecorderDeps = {}) {
    this.db = deps.db ?? defaultDb;
    this.dir = deps.dir ?? join(process.cwd(), "data", "diagnostics");
    this.cap = deps.ringCapacity ?? 500;
    this.nowMs = deps.nowMs ?? ((): number => Date.now());
    this.onSeqJump = deps.onSeqJump;
  }

  record(msg: BarCloseMessage): void {
    try {
      const c = msg.candle;
      const receivedAtMs = this.nowMs();
      const state = this.stateFor(msg.symbol, msg.timeframe);

      const prevTs = state.lastReceivedTs;

      // Ahead of the skips below: a skipped bar still used its seq.
      if (typeof msg.seq === "number") {
        const jumped = state.lastSeq !== null && msg.seq > state.lastSeq + 1;
        state.lastSeq = msg.seq;
        if (jumped && prevTs !== null) {
          state.seqJumps++;
          this.countLoss(state, "seq_jump");
          this.notifySeqJump({
            symbol: msg.symbol,
            timeframe: msg.timeframe as LiveTimeframe,
            sinceTs: prevTs,
          });
        }
      }

      if (prevTs !== null && c.timestamp === prevTs) {
        state.dupCount++;
        return;
      }
      if (prevTs !== null && c.timestamp < prevTs) {
        state.outOfOrderCount++;
        return;
      }

      const bar: RecordedBar = {
        receivedAtMs,
        symbol: msg.symbol,
        timeframe: msg.timeframe,
        timestamp: c.timestamp,
        open: c.open,
        high: c.high,
        low: c.low,
        close: c.close,
        volume: c.volume,
        lagSeconds: Math.round(receivedAtMs / 1000 - c.timestamp),
        ...(typeof msg.seq === "number" ? { seq: msg.seq } : {}),
        ...(msg.backfill ? { backfill: true } : {}),
      };

      state.ring.push(bar);
      if (state.ring.length > this.cap) state.ring.shift();
      state.count++;
      state.lastReceivedTs = c.timestamp;
      state.lastLagSeconds = bar.lagSeconds;

      this.appendJsonl(bar);
    } catch (err) {
      const m = err instanceof Error ? err.message : String(err);
      console.error(`[live-recorder] record failed: ${m}`);
    }
  }

  /** Counts a loss the recorder cannot see itself (reconnects, NT8 rebuilds). */
  noteLoss(symbol: string, timeframe: string, cause: LossCause): void {
    this.countLoss(this.stateFor(symbol, timeframe), cause);
  }

  // A reconnect is itself the evidence, so the first seq after it is a new baseline.
  resetSeq(): void {
    for (const state of this.streams.values()) state.lastSeq = null;
  }

  lastReceivedTs(symbol: string, timeframe: string): number | null {
    return this.streams.get(`${symbol}:${timeframe}`)?.lastReceivedTs ?? null;
  }

  recent(filter: { symbol?: string; timeframe?: string; limit?: number } = {}): RecordedBar[] {
    const limit = Math.max(1, Math.min(filter.limit ?? 20, this.cap));
    const bars: RecordedBar[] = [];
    for (const state of this.streams.values()) {
      if (filter.symbol && state.symbol !== filter.symbol) continue;
      if (filter.timeframe && state.timeframe !== filter.timeframe) continue;
      bars.push(...state.ring);
    }
    bars.sort((a, b) => a.timestamp - b.timestamp);
    return bars.slice(-limit).reverse(); // newest first
  }

  status(): LiveStreamStatus[] {
    return [...this.streams.values()].map((s) => ({
      symbol: s.symbol,
      timeframe: s.timeframe,
      count: s.count,
      lastReceivedTs: s.lastReceivedTs,
      lastLagSeconds: s.lastLagSeconds,
      dupCount: s.dupCount,
      outOfOrderCount: s.outOfOrderCount,
      gapCount: s.gapCount,
      lastGapAt: s.lastGapAt,
      lastGapCause: s.lastGapCause,
      seqJumps: s.seqJumps,
    }));
  }

  private countLoss(state: StreamState, cause: LossCause): void {
    state.gapCount++;
    state.lastGapAt = Math.floor(this.nowMs() / 1000);
    state.lastGapCause = cause;
  }

  private notifySeqJump(jump: SeqJump): void {
    if (!this.onSeqJump) return;
    try {
      this.onSeqJump(jump);
    } catch (err) {
      console.error("[live-recorder] onSeqJump handler error:", err);
    }
  }

  private stateFor(symbol: string, timeframe: string): StreamState {
    const key = `${symbol}:${timeframe}`;
    let state = this.streams.get(key);
    if (!state) {
      state = this.freshState(symbol, timeframe);
      this.streams.set(key, state);
    }
    return state;
  }

  private appendJsonl(bar: RecordedBar): void {
    try {
      if (!this.dirReady) {
        mkdirSync(this.dir, { recursive: true });
        this.dirReady = true;
      }
      const file = join(
        this.dir,
        `live-bars-${bar.symbol}-${bar.timeframe}-${this.sessionDayLabel(bar)}.jsonl`,
      );
      appendFileSync(file, `${JSON.stringify(bar)}\n`);
    } catch (err) {
      const m = err instanceof Error ? err.message : String(err);
      console.error(`[live-recorder] jsonl append failed: ${m}`);
    }
  }

  private sessionDayLabel(bar: RecordedBar): string {
    try {
      const config = getInstrumentConfig(bar.symbol);
      const calendar = loadCalendar(this.db, config.session.name);
      const day = sessionDayContaining(bar.timestamp, config.session, calendar);
      if (day) return day.label;
    } catch {
      // fall through
    }
    return "nosession";
  }

  private freshState(symbol: string, timeframe: string): StreamState {
    return {
      symbol,
      timeframe,
      count: 0,
      lastReceivedTs: null,
      lastLagSeconds: null,
      dupCount: 0,
      outOfOrderCount: 0,
      gapCount: 0,
      lastGapAt: null,
      lastGapCause: null,
      seqJumps: 0,
      ring: [],
      lastSeq: null,
    };
  }
}
