import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import Database from "better-sqlite3";
import type { WebSocket } from "ws";
import { initializeSchema } from "../../db/schema.js";
import { createCandlesResponseHandler } from "../ingest.js";
import { ConnectionManager } from "../connection.js";
import type { CandlesResponseMessage } from "../protocol.js";

const unix = (y: number, mo1: number, d: number, h: number): number =>
  Math.floor(Date.UTC(y, mo1 - 1, d, h, 0, 0) / 1000);

// NQ session-day 2026-05-01 (Fri): Apr 30 18:00 EDT → May 1 17:00 EDT.
const DAY_START = unix(2026, 4, 30, 22);
const DAY_END = DAY_START + 82_800;

function memDb() {
  const db = new Database(":memory:");
  initializeSchema(db);
  return db;
}

function candlesAt(stamps: number[]) {
  return stamps.map((timestamp) => ({
    timestamp,
    open: 1,
    high: 2,
    low: 0.5,
    close: 1.5,
    volume: 10,
  }));
}

function countRows(db: Database.Database, timeframe: string): number {
  return (
    db
      .prepare(`SELECT COUNT(*) AS c FROM candles WHERE symbol = 'NQ' AND timeframe = ?`)
      .get(timeframe) as { c: number }
  ).c;
}

describe("candles_response heal handler", () => {
  it("ingests a candles_response message into the cache", () => {
    const db = memDb();
    const handler = createCandlesResponseHandler(db);
    const msg: CandlesResponseMessage = {
      v: 1,
      id: "req-1",
      type: "candles_response",
      symbol: "NQ",
      timeframe: "5m",
      candles: candlesAt([DAY_START + 300, DAY_START + 600]),
    };
    handler(msg);
    expect(countRows(db, "5m")).toBe(2);
  });

  it("runs the full ingest path — 15m responses cascade into derived TFs", () => {
    const db = memDb();
    const handler = createCandlesResponseHandler(db);
    handler({
      v: 1,
      id: "req-2",
      type: "candles_response",
      symbol: "NQ",
      timeframe: "15m",
      candles: candlesAt([DAY_START + 900, DAY_START + 1800]),
    });
    expect(countRows(db, "15m")).toBe(2);
    expect(countRows(db, "30m")).toBeGreaterThanOrEqual(1);
  });

  it("ingests 15s as a parallel raw stream with no derived cascade", () => {
    const db = memDb();
    const handler = createCandlesResponseHandler(db);
    handler({
      v: 1,
      id: "req-15s",
      type: "candles_response",
      symbol: "NQ",
      timeframe: "15s",
      candles: candlesAt([DAY_START + 15, DAY_START + 30, DAY_START + 45]),
    });
    expect(countRows(db, "15s")).toBe(3);
    // 15s must NOT feed the 15m-driven aggregation chain.
    expect(countRows(db, "30m")).toBe(0);
    expect(countRows(db, "15m")).toBe(0);
  });

  it("drops bars stamped after a calendar early close", async () => {
    const db = memDb();
    const { loadCalendar } = await import("../../core/sessions/calendar.js");
    loadCalendar(db, "cme_us_index_futures_eth"); // seeds 2026-02-16 → 13:00 close
    const handler = createCandlesResponseHandler(db);
    handler({
      v: 1,
      id: "req-hol",
      type: "candles_response",
      symbol: "NQ",
      timeframe: "15m",
      candles: candlesAt([
        unix(2026, 2, 16, 18),
        unix(2026, 2, 16, 19),
      ]),
    });
    expect(countRows(db, "15m")).toBe(1);
  });

  it("never throws — a bad message is logged and dropped", () => {
    const db = memDb();
    const handler = createCandlesResponseHandler(db);
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(() =>
      handler({
        v: 1,
        id: "req-3",
        type: "candles_response",
        symbol: "NQ",
        timeframe: "30m", // not a raw TF — ingestCandles throws internally
        candles: candlesAt([DAY_START + 1800]),
      }),
    ).not.toThrow();
    expect(errSpy).toHaveBeenCalled();
    errSpy.mockRestore();
  });
});

describe("Simulated Data Feed quarantine", () => {
  it("rejects candles served by the Simulated Data Feed — nothing is cached", () => {
    const db = memDb();
    const handler = createCandlesResponseHandler(db);
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    handler({
      v: 1,
      id: "sim-1",
      type: "candles_response",
      symbol: "NQ",
      timeframe: "5m",
      candles: candlesAt([DAY_START + 300, DAY_START + 600]),
      dataSource: "Simulated Data Feed",
    });
    expect(countRows(db, "5m")).toBe(0);
    expect(errSpy).toHaveBeenCalledWith(
      expect.stringMatching(/REJECTED.*Simulated Data Feed/),
    );
    errSpy.mockRestore();
  });

  it("matches the sim feed case-insensitively and trims surrounding whitespace", () => {
    const db = memDb();
    const handler = createCandlesResponseHandler(db);
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    handler({
      v: 1,
      id: "sim-2",
      type: "candles_response",
      symbol: "NQ",
      timeframe: "5m",
      candles: candlesAt([DAY_START + 300]),
      dataSource: "  simulated DATA feed  ",
    });
    expect(countRows(db, "5m")).toBe(0);
    errSpy.mockRestore();
  });

  it("ingests bars from a real feed (Rithmic)", () => {
    const db = memDb();
    const handler = createCandlesResponseHandler(db);
    handler({
      v: 1,
      id: "real-1",
      type: "candles_response",
      symbol: "NQ",
      timeframe: "5m",
      candles: candlesAt([DAY_START + 300, DAY_START + 600]),
      dataSource: "Rithmic",
    });
    expect(countRows(db, "5m")).toBe(2);
  });

  it("ingests when dataSource is absent — older AddOn provenance is treated as real", () => {
    const db = memDb();
    const handler = createCandlesResponseHandler(db);
    handler({
      v: 1,
      id: "legacy-1",
      type: "candles_response",
      symbol: "NQ",
      timeframe: "5m",
      candles: candlesAt([DAY_START + 300]),
    });
    expect(countRows(db, "5m")).toBe(1);
  });
});

describe("the day record a candles_response leaves", () => {
  const ANSWERED = DAY_END + 3600;
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(ANSWERED * 1000);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const wholeDay = { type: "request_candles", payload: { from: DAY_START, to: DAY_END } };
  const response = (over: Partial<CandlesResponseMessage> = {}): CandlesResponseMessage => ({
    v: 1,
    id: "req-day",
    type: "candles_response",
    symbol: "NQ",
    timeframe: "5m",
    candles: candlesAt([DAY_START + 300, DAY_START + 600]),
    dataSource: "Rithmic",
    ...over,
  });
  const records = (db: Database.Database) =>
    db.prepare(`SELECT * FROM day_records`).all() as Array<Record<string, unknown>>;

  it("is written for the day the request covered, after the bars are ingested", () => {
    const db = memDb();
    createCandlesResponseHandler(db)(response(), wholeDay);
    expect(records(db)).toEqual([
      expect.objectContaining({
        symbol: "NQ",
        timeframe: "5m",
        session_day: "2026-05-01",
        answered_at: ANSWERED,
        request_from: DAY_START,
        request_to: DAY_END,
        data_source: "Rithmic",
        bars: 2,
        volume: 20,
        gap_secs: DAY_END - (DAY_START + 600),
        gap_from: DAY_START + 600,
      }),
    ]);
  });

  it("is written for a day NT8 sent no bars for", () => {
    const db = memDb();
    createCandlesResponseHandler(db)(response({ candles: [] }), wholeDay);
    expect(records(db)).toEqual([
      expect.objectContaining({ session_day: "2026-05-01", bars: 0, gap_secs: 82_800 }),
    ]);
  });

  it("is not written without the request, or for a request over part of the day", () => {
    const db = memDb();
    const handler = createCandlesResponseHandler(db);
    handler(response());
    handler(response(), { type: "request_candles", payload: { from: DAY_START, to: DAY_END - 300 } });
    expect(records(db)).toEqual([]);
  });

  it("is not written when NT8 had no data provider connected, or served the sim feed", () => {
    const db = memDb();
    const handler = createCandlesResponseHandler(db);
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    handler(response({ dataSource: "" }), wholeDay);
    handler(response({ dataSource: undefined }), wholeDay);
    handler(response({ dataSource: "Simulated Data Feed" }), wholeDay);
    errSpy.mockRestore();
    expect(records(db)).toEqual([]);
  });
});

describe("late candles_response through the connection layer", () => {
  function fakeSocket() {
    const listeners = new Map<string, (...args: never[]) => void>();
    const sent: string[] = [];
    const socket = {
      on(event: string, cb: (...args: never[]) => void) {
        listeners.set(event, cb);
      },
      send(data: string) {
        sent.push(data);
      },
      close() {
        // handleClose is driven manually in the test teardown
      },
    } as unknown as WebSocket;
    return { socket, listeners, sent };
  }

  it("a response arriving after the request timed out still heals the cache", async () => {
    const db = memDb();
    const cm = new ConnectionManager();
    const { socket, listeners, sent } = fakeSocket();
    cm.attach(socket);
    cm.onMessage("candles_response", createCandlesResponseHandler(db));

    const pending = cm.request(
      "request_candles",
      { symbol: "NQ", timeframe: "5m", from: DAY_START, to: DAY_START + 900 },
      10,
    );
    // The bridge core timeout message is neutral now (the "downloading history"
    // hint moved to the candle call sites); it just says the request timed out.
    await expect(pending).rejects.toThrow(/timed out/);
    await expect(pending).rejects.not.toThrow(/downloading history/);

    // NT8 finishes late and sends the correlated response anyway.
    const envelope = JSON.parse(sent[0]) as { id: string };
    const late = JSON.stringify({
      v: 1,
      id: envelope.id,
      type: "candles_response",
      symbol: "NQ",
      timeframe: "5m",
      candles: candlesAt([DAY_START + 300, DAY_START + 600, DAY_START + 900]),
    });
    listeners.get("message")!(late as never);

    expect(countRows(db, "5m")).toBe(3);

    // Teardown: close the connection so the heartbeat watchdog is cleared.
    listeners.get("close")!(1000 as never, Buffer.from("") as never);
  });

  it("a late response is still recorded against the window that was asked for", async () => {
    const db = memDb();
    const cm = new ConnectionManager();
    const { socket, listeners, sent } = fakeSocket();
    cm.attach(socket);
    cm.onMessage("candles_response", createCandlesResponseHandler(db));

    const pending = cm.request(
      "request_candles",
      { symbol: "NQ", timeframe: "5m", from: DAY_START, to: DAY_END },
      10,
    );
    await expect(pending).rejects.toThrow(/timed out/);

    const envelope = JSON.parse(sent[0]) as { id: string };
    const late = JSON.stringify({
      v: 1,
      id: envelope.id,
      type: "candles_response",
      symbol: "NQ",
      timeframe: "5m",
      candles: candlesAt([DAY_START + 300]),
      dataSource: "Rithmic",
    });
    listeners.get("message")!(late as never);

    expect(
      db.prepare(`SELECT session_day, request_to, bars FROM day_records`).all(),
    ).toEqual([{ session_day: "2026-05-01", request_to: DAY_END, bars: 1 }]);

    listeners.get("close")!(1000 as never, Buffer.from("") as never);
  });
});
