import { describe, it, expect, vi } from "vitest";
import Database from "better-sqlite3";
import { mkdtempSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { initializeSchema } from "../../db/schema.js";
import { createLiveFeedRuntime, type LiveFeedRuntimeDeps } from "../runtime.js";
import { MCP_SOURCE } from "../registry.js";
import type { LiveBarEvent } from "../bus.js";
import { BARS_REBUILT_CAP, NT8_ZONE_CAP } from "../../bridge/caps.js";
import type {
  BarCloseMessage,
  BarsRebuiltMessage,
  HelloMessage,
  SubscribeAckMessage,
} from "../../bridge/protocol.js";

const unix = (y: number, mo1: number, d: number, h: number, mi = 0): number =>
  Math.floor(Date.UTC(y, mo1 - 1, d, h, mi, 0) / 1000);

// NQ session-day 2026-05-01 (Fri): Apr 30 18:00 EDT → May 1 17:00 EDT.
const DAY_START = unix(2026, 4, 30, 22);
const t5 = (i: number): number => DAY_START + i * 300;
const NOW = t5(10) + 60; // mid-session, just after stamp 10

function memDb() {
  const db = new Database(":memory:");
  initializeSchema(db);
  return db;
}

function seedCandles(db: Database.Database, stamps: number[]) {
  const stmt = db.prepare(
    `INSERT OR REPLACE INTO candles (symbol, timeframe, timestamp, open, high, low, close, volume)
     VALUES ('NQ', '5m', ?, 100, 101, 99, 100.5, 10)`,
  );
  for (const ts of stamps) stmt.run(ts);
}

function ack(over: Partial<SubscribeAckMessage> = {}): SubscribeAckMessage {
  return {
    v: 1, id: "a", type: "subscribe_ack", symbol: "NQ", timeframe: "5m",
    contract: "NQ 09-26", seedCount: 30, seedLastTs: t5(1), alreadyActive: false,
    ...over,
  };
}

function hello(over: Partial<HelloMessage> = {}): HelloMessage {
  return { v: 1, type: "hello", ntVersion: "NT8", instruments: ["NQ"], ...over };
}

function barClose(ts: number, seq = 1): BarCloseMessage {
  return {
    v: 1, type: "bar_close", symbol: "NQ", timeframe: "5m",
    candle: { timestamp: ts, open: 100, high: 101, low: 99, close: 100.5, volume: 10 },
    seq, contract: "NQ 09-26",
  };
}

function rebuilt(over: Partial<BarsRebuiltMessage> = {}): BarsRebuiltMessage {
  return {
    v: 1, type: "bars_rebuilt", symbol: "NQ", timeframe: "5m",
    contract: "NQ 09-26", reason: "feed_reconnect", seedLastTs: t5(9),
    ...over,
  };
}

function deferred(): { promise: Promise<unknown>; resolve: (v: unknown) => void; reject: (e: Error) => void } {
  let resolve!: (v: unknown) => void;
  let reject!: (e: Error) => void;
  const promise = new Promise<unknown>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeRuntime(over: Partial<LiveFeedRuntimeDeps> = {}) {
  const db = over.db ?? memDb();
  const deps: LiveFeedRuntimeDeps = {
    db,
    request: vi.fn(async (type: string) =>
      type === "subscribe_bars" ? ack() : {},
    ),
    isConnected: () => true,
    nowUnix: () => NOW,
    nowMs: () => NOW * 1000,
    recorderDir: mkdtempSync(join(tmpdir(), "live-rt-")),
    onWarn: vi.fn(),
    ...over,
  };
  return { runtime: createLiveFeedRuntime(deps), deps, db };
}

function candleAsks(request: LiveFeedRuntimeDeps["request"]): Array<Record<string, unknown>> {
  return (request as ReturnType<typeof vi.fn>).mock.calls
    .filter((c) => c[0] === "request_candles")
    .map((c) => c[1] as Record<string, unknown>);
}

function heldAnswer() {
  const answer = deferred();
  const request = vi.fn(async (type: string) => {
    if (type === "subscribe_bars") return ack();
    if (type === "request_candles") return answer.promise;
    return {};
  });
  return { answer, request };
}

describe("bar_close flow", () => {
  it("records, notes, then publishes — in that order", async () => {
    const { runtime } = makeRuntime();
    await runtime.registry.ensure("NQ", "5m", MCP_SOURCE);
    const calls: string[] = [];
    const recordSpy = vi.spyOn(runtime.recorder, "record").mockImplementation(() => {
      calls.push("record");
    });
    const noteSpy = vi.spyOn(runtime.registry, "noteBar").mockImplementation(() => {
      calls.push("note");
    });
    runtime.bus.subscribe(() => calls.push("publish"));
    runtime.handleBarClose(barClose(t5(2)));
    expect(calls).toEqual(["record", "note", "publish"]);
    recordSpy.mockRestore();
    noteSpy.mockRestore();
  });

  it("publishes the full event shape", () => {
    const { runtime } = makeRuntime();
    const events: unknown[] = [];
    runtime.bus.subscribe((e) => events.push(e));
    runtime.handleBarClose(barClose(t5(2)));
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      symbol: "NQ",
      timeframe: "5m",
      seq: 1,
      contract: "NQ 09-26",
      candle: { timestamp: t5(2) },
    });
  });

  it("an OHLC-invalid bar is dropped before the recorder, registry, and bus", () => {
    const { runtime } = makeRuntime();
    const events: unknown[] = [];
    runtime.bus.subscribe((e) => events.push(e));
    const glitched: BarCloseMessage = {
      v: 1, type: "bar_close", symbol: "NQ", timeframe: "5m",
      // high below the body — the exact shape ingest rejects
      candle: { timestamp: t5(2), open: 100, high: 99, low: 98, close: 100.5, volume: 10 },
      seq: 1,
    };
    runtime.handleBarClose(glitched);
    expect(events).toHaveLength(0);
    expect(runtime.recorder.recent({ limit: 10 })).toHaveLength(0);
    expect(runtime.registry.list().every((s) => s.lastTs === null)).toBe(true);
  });

  it("a throwing bus listener cannot break the flow", () => {
    const { runtime } = makeRuntime();
    runtime.bus.subscribe(() => {
      throw new Error("consumer bug");
    });
    const events: unknown[] = [];
    runtime.bus.subscribe((e) => events.push(e));
    expect(() => runtime.handleBarClose(barClose(t5(2)))).not.toThrow();
    expect(events).toHaveLength(1);
  });

  it("a jump in bar times with unbroken seq asks NT8 nothing", () => {
    const { runtime, deps } = makeRuntime();
    runtime.handleBarClose(barClose(t5(1), 1));
    runtime.handleBarClose(barClose(t5(4), 2));
    expect(candleAsks(deps.request)).toHaveLength(0);
  });

  it("a seq jump asks NT8 once, from the last bar received to now", async () => {
    const { runtime, deps } = makeRuntime();
    runtime.handleBarClose(barClose(t5(1), 1));
    runtime.handleBarClose(barClose(t5(4), 5));
    await vi.waitFor(() => {
      expect(candleAsks(deps.request)).toEqual([
        expect.objectContaining({ symbol: "NQ", timeframe: "5m", from: t5(1), to: NOW }),
      ]);
    });
  });
});

describe("holding bars during a catch-up", () => {
  it("publishes bars that arrived during the ask once it answers, all but the newest tagged backfill", async () => {
    const { answer, request } = heldAnswer();
    const { runtime } = makeRuntime({ request });
    const events: LiveBarEvent[] = [];
    runtime.bus.subscribe((e) => events.push(e));

    runtime.handleBarClose(barClose(t5(1), 1));
    runtime.handleBarClose(barClose(t5(4), 5));
    runtime.handleBarClose(barClose(t5(5), 6));
    expect(events.map((e) => e.candle.timestamp)).toEqual([t5(1)]);

    answer.resolve({});
    await vi.waitFor(() => expect(events).toHaveLength(3));
    expect(events.slice(1).map((e) => [e.candle.timestamp, e.backfill ?? false])).toEqual([
      [t5(4), true],
      [t5(5), false],
    ]);
  });

  it("releases the held bars when the ask fails", async () => {
    const { answer, request } = heldAnswer();
    const { runtime } = makeRuntime({ request });
    const events: LiveBarEvent[] = [];
    runtime.bus.subscribe((e) => events.push(e));

    runtime.handleBarClose(barClose(t5(1), 1));
    runtime.handleBarClose(barClose(t5(4), 5));
    answer.reject(new Error("timed out"));
    await vi.waitFor(() => expect(events).toHaveLength(2));
    expect(events[1].backfill).toBeUndefined();
  });

  it("keeps holding through a follow-up ask", async () => {
    const first = deferred();
    const second = deferred();
    const request = vi
      .fn()
      .mockImplementationOnce(() => first.promise)
      .mockImplementationOnce(() => second.promise);
    const { runtime } = makeRuntime({ request: request as LiveFeedRuntimeDeps["request"] });
    const events: LiveBarEvent[] = [];
    runtime.bus.subscribe((e) => events.push(e));

    runtime.handleBarClose(barClose(t5(1), 1));
    runtime.handleBarClose(barClose(t5(3), 4));
    runtime.handleBarClose(barClose(t5(5), 9));
    first.resolve({});
    await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(2));
    expect(events).toHaveLength(1);

    second.resolve({});
    await vi.waitFor(() => expect(events).toHaveLength(3));
  });
});

describe("hello handling", () => {
  it("warns only when an Eastern-assuming AddOn meets a non-Eastern NT8", async () => {
    const onWarn = vi.fn();
    const { runtime } = makeRuntime({ onWarn });
    await runtime.handleHello(hello({ timeZone: "Pacific Standard Time", caps: [BARS_REBUILT_CAP] }));
    expect(onWarn).toHaveBeenCalledWith(expect.stringMatching(/Pacific.*recompile/));
    onWarn.mockClear();
    await runtime.handleHello(hello({ timeZone: "Eastern Standard Time", caps: [BARS_REBUILT_CAP] }));
    await runtime.handleHello(
      hello({ timeZone: "Pacific Standard Time", caps: [NT8_ZONE_CAP, BARS_REBUILT_CAP] }),
    );
    expect(onWarn).not.toHaveBeenCalled();
  });

  it("warns when the AddOn would rebuild a stream without saying so", async () => {
    const onWarn = vi.fn();
    const { runtime } = makeRuntime({ onWarn });
    await runtime.handleHello(hello({ caps: [NT8_ZONE_CAP] }));
    expect(onWarn).toHaveBeenCalledWith(expect.stringMatching(/feed reconnect.*recompile/));
  });

  it("replays subscriptions on hello", async () => {
    const { runtime, deps } = makeRuntime();
    await runtime.registry.ensure("NQ", "5m", MCP_SOURCE);
    (deps.request as ReturnType<typeof vi.fn>).mockClear();
    await runtime.handleHello(hello());
    expect(deps.request).toHaveBeenCalledWith(
      "subscribe_bars",
      expect.objectContaining({ symbol: "NQ", timeframe: "5m" }),
      expect.any(Number),
    );
  });

  it("late subscribe_ack reconciles registry state", async () => {
    const request = vi.fn(async (type: string) => {
      if (type === "subscribe_bars") throw new Error("timed out");
      return {};
    });
    const { runtime } = makeRuntime({ request });
    await runtime.registry.ensure("NQ", "5m", MCP_SOURCE);
    expect(runtime.registry.list()[0].acked).toBe(false);
    runtime.handleSubscribeAck(ack());
    expect(runtime.registry.list()[0].acked).toBe(true);
  });

  it("asks each subscription from the last bar this process received", async () => {
    const { runtime, deps } = makeRuntime();
    await runtime.registry.ensure("NQ", "5m", MCP_SOURCE);
    runtime.handleBarClose(barClose(t5(8)));
    await runtime.handleHello(hello());
    expect(candleAsks(deps.request)).toEqual([
      expect.objectContaining({ from: t5(8), to: NOW }),
    ]);
  });

  it("in a fresh process asks from the cache's newest bar, even when the cache looks current", async () => {
    const db = memDb();
    seedCandles(db, [t5(9), t5(10)]);
    const { runtime, deps } = makeRuntime({ db });
    await runtime.registry.ensure("NQ", "5m", MCP_SOURCE);
    await runtime.handleHello(hello());
    expect(candleAsks(deps.request)).toEqual([
      expect.objectContaining({ from: t5(10), to: NOW }),
    ]);
  });

  it("asks nothing when neither the process nor the cache has a bar", async () => {
    const { runtime, deps } = makeRuntime();
    await runtime.registry.ensure("NQ", "5m", MCP_SOURCE);
    await runtime.handleHello(hello());
    expect(candleAsks(deps.request)).toHaveLength(0);
  });

  it("counts the reconnect once: the next seq is a new baseline", async () => {
    const { runtime, deps } = makeRuntime();
    await runtime.registry.ensure("NQ", "5m", MCP_SOURCE);
    runtime.handleBarClose(barClose(t5(1), 1));
    await runtime.handleHello(hello());
    runtime.handleBarClose(barClose(t5(4), 9));
    await vi.waitFor(() => expect(runtime.healer.busy("NQ", "5m")).toBe(false));
    expect(candleAsks(deps.request)).toHaveLength(1);
    expect(runtime.recorder.status()[0]).toMatchObject({
      gapCount: 1,
      seqJumps: 0,
      lastGapCause: "bridge_reconnect",
    });
  });

  it("asks after the replay, from the bar on hand at hello, holding bars meanwhile", async () => {
    const replayed = deferred();
    let subscribes = 0;
    let now = NOW;
    const request = vi.fn(async (type: string) => {
      if (type === "subscribe_bars") return ++subscribes === 1 ? ack() : replayed.promise;
      return {};
    });
    const { runtime, deps } = makeRuntime({ request, nowUnix: () => now });
    await runtime.registry.ensure("NQ", "5m", MCP_SOURCE);
    runtime.handleBarClose(barClose(t5(8)));
    const events: LiveBarEvent[] = [];
    runtime.bus.subscribe((e) => events.push(e));

    const done = runtime.handleHello(hello());
    runtime.handleBarClose(barClose(t5(9), 1));
    now = NOW + 7;
    expect(candleAsks(deps.request)).toHaveLength(0);
    expect(events).toHaveLength(0);

    replayed.resolve(ack());
    await done;
    expect(candleAsks(deps.request)).toEqual([
      expect.objectContaining({ from: t5(8), to: NOW + 7 }),
    ]);
    await vi.waitFor(() => expect(events.map((e) => e.candle.timestamp)).toEqual([t5(9)]));
  });

  it("with nothing to ask from, lets bars through again after the replay", async () => {
    const { runtime } = makeRuntime();
    await runtime.registry.ensure("NQ", "5m", MCP_SOURCE);
    const events: LiveBarEvent[] = [];
    runtime.bus.subscribe((e) => events.push(e));
    await runtime.handleHello(hello());
    runtime.handleBarClose(barClose(t5(2)));
    expect(events).toHaveLength(1);
  });

  it("holds bars that arrive while the reconnect's ask is out", async () => {
    const { answer, request } = heldAnswer();
    const { runtime } = makeRuntime({ request });
    await runtime.registry.ensure("NQ", "5m", MCP_SOURCE);
    runtime.handleBarClose(barClose(t5(1), 1));
    const events: LiveBarEvent[] = [];
    runtime.bus.subscribe((e) => events.push(e));

    await runtime.handleHello(hello());
    runtime.handleBarClose(barClose(t5(6), 7));
    expect(events).toHaveLength(0);
    answer.resolve({});
    await vi.waitFor(() => expect(events).toHaveLength(1));
  });
});

describe("a new upstream subscription", () => {
  it("asks from the cache's newest bar the first time", async () => {
    const db = memDb();
    seedCandles(db, [t5(3)]);
    const { runtime, deps } = makeRuntime({ db });
    expect((await runtime.ensure("NQ", "5m", "consumer:1")).ok).toBe(true);
    expect(candleAsks(deps.request)).toEqual([
      expect.objectContaining({ from: t5(3), to: NOW }),
    ]);
  });

  it("dropped and subscribed again, asks from the last bar received", async () => {
    const { runtime, deps } = makeRuntime();
    await runtime.ensure("NQ", "5m", "consumer:1");
    runtime.handleBarClose(barClose(t5(2), 7));
    await runtime.registry.release("NQ", "5m", "consumer:1");
    expect(runtime.registry.list()).toHaveLength(0);

    await runtime.ensure("NQ", "5m", "consumer:2");
    expect(candleAsks(deps.request)).toEqual([
      expect.objectContaining({ from: t5(2), to: NOW }),
    ]);
  });

  it("asks nothing when the stream is already live or the subscribe fails", async () => {
    const db = memDb();
    seedCandles(db, [t5(3)]);
    const { runtime, deps } = makeRuntime({ db });
    await runtime.ensure("NQ", "5m", "consumer:1");
    await runtime.ensure("NQ", "5m", "consumer:2");
    expect(candleAsks(deps.request)).toHaveLength(1);

    const request = vi.fn(async (type: string) => {
      if (type === "subscribe_bars") throw new Error("seed failed");
      return {};
    });
    const failing = makeRuntime({ db, request });
    expect((await failing.runtime.ensure("NQ", "5m", "consumer:1")).ok).toBe(false);
    expect(candleAsks(failing.deps.request)).toHaveLength(0);
  });
});

describe("bars_rebuilt", () => {
  it("asks from the last bar received and takes the contract NT8 rebuilt on", async () => {
    const { runtime, deps } = makeRuntime();
    await runtime.registry.ensure("NQ", "5m", MCP_SOURCE);
    runtime.handleBarClose(barClose(t5(2)));
    runtime.handleBarsRebuilt(rebuilt({ reason: "rollover", contract: "NQ 12-26" }));
    await vi.waitFor(() => {
      expect(candleAsks(deps.request)).toEqual([
        expect.objectContaining({ from: t5(2), to: NOW }),
      ]);
    });
    expect(runtime.registry.list()[0]).toMatchObject({ acked: true, contract: "NQ 12-26" });
    expect(runtime.recorder.status()[0]).toMatchObject({ gapCount: 1, lastGapCause: "rollover" });
  });

  it("a failed rebuild marks the stream down and still asks for what was missed", async () => {
    const { runtime, deps } = makeRuntime();
    await runtime.registry.ensure("NQ", "5m", MCP_SOURCE);
    runtime.handleBarClose(barClose(t5(2)));
    runtime.handleBarsRebuilt(rebuilt({ seedLastTs: 0, error: "seed failed: UserAbort" }));
    expect(runtime.registry.list()[0]).toMatchObject({
      acked: false,
      lastError: expect.stringMatching(/feed_reconnect.*seed failed/),
    });
    await vi.waitFor(() => expect(candleAsks(deps.request)).toHaveLength(1));
  });

  it("ignores a stream that is not subscribed here", () => {
    const { runtime, deps } = makeRuntime();
    runtime.handleBarsRebuilt(rebuilt());
    expect(candleAsks(deps.request)).toHaveLength(0);
    expect(runtime.recorder.status()).toHaveLength(0);
  });
});
