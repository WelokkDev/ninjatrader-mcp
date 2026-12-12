import { describe, it, expect } from "vitest";
import Database from "better-sqlite3";
import { mkdtempSync, readdirSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { initializeSchema } from "../../db/schema.js";
import { LiveBarRecorder, type SeqJump } from "../recorder.js";
import type { BarCloseMessage } from "../../bridge/protocol.js";

const unix = (y: number, mo1: number, d: number, h: number): number =>
  Math.floor(Date.UTC(y, mo1 - 1, d, h, 0, 0) / 1000);

// NQ session-day 2026-05-01 (Fri): Apr 30 18:00 EDT → May 1 17:00 EDT.
const DAY_START = unix(2026, 4, 30, 22);
const DAY_END = DAY_START + 82_800;
// Next session-day 2026-05-04 (Mon): opens Sunday May 3 18:00 EDT.
const SUNDAY_OPEN = unix(2026, 5, 3, 22);

const t5 = (i: number): number => DAY_START + i * 300; // canonical 5m stamps

function memDb() {
  const db = new Database(":memory:");
  initializeSchema(db);
  return db;
}

function bar(over: {
  ts: number;
  symbol?: string;
  timeframe?: string;
  seq?: number;
  backfill?: boolean;
}): BarCloseMessage {
  return {
    v: 1,
    type: "bar_close",
    symbol: over.symbol ?? "NQ",
    timeframe: over.timeframe ?? "5m",
    candle: {
      timestamp: over.ts,
      open: 100, high: 101, low: 99, close: 100.5, volume: 10,
    },
    ...(over.seq !== undefined ? { seq: over.seq } : {}),
    ...(over.backfill !== undefined ? { backfill: over.backfill } : {}),
  };
}

function makeRecorder(over: {
  onSeqJump?: (j: SeqJump) => void;
  ringCapacity?: number;
  dir?: string;
} = {}) {
  return new LiveBarRecorder({
    db: memDb(),
    dir: over.dir ?? mkdtempSync(join(tmpdir(), "live-rec-")),
    ringCapacity: over.ringCapacity ?? 500,
    nowMs: () => (t5(300) + 1) * 1000,
    onSeqJump: over.onSeqJump,
  });
}

describe("rings and counters", () => {
  it("keeps a per-(symbol,timeframe) ring with per-key eviction", () => {
    const rec = makeRecorder({ ringCapacity: 3 });
    for (let i = 1; i <= 4; i++) rec.record(bar({ ts: t5(i) }));
    rec.record(bar({ ts: t5(1), timeframe: "15m" }));
    const fiveMin = rec.recent({ symbol: "NQ", timeframe: "5m", limit: 10 });
    expect(fiveMin).toHaveLength(3);
    expect(fiveMin[0].timestamp).toBe(t5(4)); // newest first
    expect(rec.recent({ symbol: "NQ", timeframe: "15m", limit: 10 })).toHaveLength(1);
  });

  it("counts an exact-duplicate timestamp as dup and skips it", () => {
    const rec = makeRecorder();
    rec.record(bar({ ts: t5(1) }));
    rec.record(bar({ ts: t5(1) }));
    expect(rec.recent({ limit: 10 })).toHaveLength(1);
    expect(rec.status()[0].dupCount).toBe(1);
  });

  it("counts an older-than-last timestamp as out-of-order and skips it", () => {
    const rec = makeRecorder();
    rec.record(bar({ ts: t5(2) }));
    rec.record(bar({ ts: t5(1) }));
    expect(rec.recent({ limit: 10 })).toHaveLength(1);
    expect(rec.status()[0].outOfOrderCount).toBe(1);
  });

  it("keeps the backfill tag on the recorded bar", () => {
    const rec = makeRecorder();
    rec.record(bar({ ts: t5(1), seq: 1, backfill: true }));
    expect(rec.recent({ limit: 1 })[0].backfill).toBe(true);
  });
});

describe("loss evidence", () => {
  it("a silent 1s stretch with unbroken seq is a quiet market, not a gap", () => {
    const jumps: SeqJump[] = [];
    const rec = makeRecorder({ onSeqJump: (j) => jumps.push(j) });
    const t = DAY_START + 3_600;
    rec.record(bar({ ts: t, timeframe: "1s", seq: 1 }));
    rec.record(bar({ ts: t + 200, timeframe: "1s", seq: 2 }));
    expect(jumps).toHaveLength(0);
    expect(rec.status()[0].gapCount).toBe(0);
  });

  it("the weekend break with unbroken seq is not a gap", () => {
    const jumps: SeqJump[] = [];
    const rec = makeRecorder({ onSeqJump: (j) => jumps.push(j) });
    rec.record(bar({ ts: DAY_END, seq: 7 }));
    rec.record(bar({ ts: SUNDAY_OPEN + 300, seq: 8 }));
    expect(jumps).toHaveLength(0);
  });

  it("a seq jump is a loss, anchored on the last bar received before it", () => {
    const jumps: SeqJump[] = [];
    const rec = makeRecorder({ onSeqJump: (j) => jumps.push(j) });
    rec.record(bar({ ts: t5(1), seq: 1 }));
    rec.record(bar({ ts: t5(2), seq: 5 }));
    expect(jumps).toEqual([{ symbol: "NQ", timeframe: "5m", sinceTs: t5(1) }]);
    expect(rec.status()[0]).toMatchObject({
      gapCount: 1,
      seqJumps: 1,
      lastGapCause: "seq_jump",
      lastGapAt: t5(300) + 1,
    });
  });

  it("a skipped duplicate or late bar still uses its seq, so the next bar is not a jump", () => {
    const jumps: SeqJump[] = [];
    const rec = makeRecorder({ onSeqJump: (j) => jumps.push(j) });
    rec.record(bar({ ts: t5(2), seq: 1 }));
    rec.record(bar({ ts: t5(2), seq: 2 }));
    rec.record(bar({ ts: t5(1), seq: 3 }));
    rec.record(bar({ ts: t5(3), seq: 4 }));
    expect(jumps).toHaveLength(0);
    expect(rec.status()[0]).toMatchObject({ dupCount: 1, outOfOrderCount: 1, gapCount: 0 });
  });

  it("a seq jump that lands on a duplicate is still a loss", () => {
    const jumps: SeqJump[] = [];
    const rec = makeRecorder({ onSeqJump: (j) => jumps.push(j) });
    rec.record(bar({ ts: t5(2), seq: 1 }));
    rec.record(bar({ ts: t5(2), seq: 5 }));
    expect(jumps).toEqual([{ symbol: "NQ", timeframe: "5m", sinceTs: t5(2) }]);
    expect(rec.status()[0]).toMatchObject({ dupCount: 1, seqJumps: 1 });
  });

  it("a seq reset is a new subscription, not a loss", () => {
    const jumps: SeqJump[] = [];
    const rec = makeRecorder({ onSeqJump: (j) => jumps.push(j) });
    rec.record(bar({ ts: t5(1), seq: 41 }));
    rec.record(bar({ ts: t5(2), seq: 1 }));
    rec.record(bar({ ts: t5(3), seq: 2 }));
    expect(jumps).toHaveLength(0);
    expect(rec.status()[0].seqJumps).toBe(0);
  });

  it("after resetSeq the next seq is a new baseline, so a reconnect counts once", () => {
    const jumps: SeqJump[] = [];
    const rec = makeRecorder({ onSeqJump: (j) => jumps.push(j) });
    rec.record(bar({ ts: t5(1), seq: 1 }));
    rec.resetSeq();
    rec.record(bar({ ts: t5(4), seq: 9 }));
    expect(jumps).toHaveLength(0);
    expect(rec.lastReceivedTs("NQ", "5m")).toBe(t5(4));
  });

  it("noteLoss counts a cause the recorder cannot see, even before any bar", () => {
    const rec = makeRecorder();
    rec.noteLoss("NQ", "1s", "feed_reconnect");
    expect(rec.status()).toEqual([
      expect.objectContaining({
        symbol: "NQ",
        timeframe: "1s",
        count: 0,
        gapCount: 1,
        lastGapCause: "feed_reconnect",
      }),
    ]);
    expect(rec.lastReceivedTs("NQ", "1s")).toBeNull();
  });

  it("an unknown symbol records without crashing", () => {
    const rec = makeRecorder();
    rec.record(bar({ ts: t5(1), symbol: "ZZZ", seq: 1 }));
    rec.record(bar({ ts: t5(9), symbol: "ZZZ", seq: 2 }));
    expect(rec.recent({ symbol: "ZZZ", limit: 10 })).toHaveLength(2);
  });
});

describe("JSONL diagnostics", () => {
  it("names files by session-day label", () => {
    const dir = mkdtempSync(join(tmpdir(), "live-rec-jsonl-"));
    const rec = makeRecorder({ dir });
    rec.record(bar({ ts: t5(1) }));
    const files = readdirSync(dir);
    expect(files).toEqual(["live-bars-NQ-5m-2026-05-01.jsonl"]);
  });
});
