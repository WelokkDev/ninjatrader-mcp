import { describe, it, expect } from "vitest";
import Database from "better-sqlite3";
import { initializeSchema } from "../../../db/schema.js";
import { ingestCandles } from "../../../bridge/ingest.js";
import {
  answeredWhole,
  CLOSE_SETTLE_SECS,
  measureSessionDay,
  recordAnsweredDays,
  recordsBeganAt,
} from "../day-records.js";
import type { SessionDay } from "../../sessions/types.js";
import type { Timeframe } from "../../types.js";

const unix = (y: number, mo1: number, d: number, h: number): number =>
  Math.floor(Date.UTC(y, mo1 - 1, d, h, 0, 0) / 1000);

// Mon 2026-05-04 and Tue 2026-05-05 NQ session-days (EDT).
const D1: SessionDay = { label: "2026-05-04", startUnix: unix(2026, 5, 3, 22), endUnix: unix(2026, 5, 4, 21) };
const D2: SessionDay = { label: "2026-05-05", startUnix: unix(2026, 5, 4, 22), endUnix: unix(2026, 5, 5, 21) };
const AFTER = D2.endUnix + 3600;

function memDb() {
  const db = new Database(":memory:");
  initializeSchema(db);
  return db;
}

function seed(
  db: Database.Database,
  timeframe: Timeframe,
  stamps: readonly number[],
  bar: { high?: number; low?: number; volume?: number; basis?: string | null } = {},
): void {
  const stmt = db.prepare(
    `INSERT OR REPLACE INTO candles
       (symbol, timeframe, timestamp, open, high, low, close, volume, price_basis)
     VALUES ('NQ', ?, ?, 1, ?, ?, 1, ?, ?)`,
  );
  for (const t of stamps) {
    stmt.run(timeframe, t, bar.high ?? 2, bar.low ?? 0.5, bar.volume ?? 10, bar.basis ?? null);
  }
}

const fiveMinuteStamps = (day: SessionDay): number[] =>
  Array.from({ length: 276 }, (_, i) => day.startUnix + (i + 1) * 300);

const rowFor = (db: Database.Database, timeframe: string, day: SessionDay) =>
  db
    .prepare(`SELECT * FROM day_records WHERE symbol = 'NQ' AND timeframe = ? AND session_day = ?`)
    .get(timeframe, day.label) as Record<string, unknown> | undefined;

describe("measureSessionDay", () => {
  it("reports no gap for a day with a bar in every bucket", () => {
    const db = memDb();
    seed(db, "5m", fiveMinuteStamps(D1));
    expect(measureSessionDay(db, "NQ", "5m", D1)).toEqual({
      bars: 276,
      volume: 2760,
      high: 2,
      low: 0.5,
      firstTs: D1.startUnix + 300,
      lastTs: D1.endUnix,
      gapSecs: 0,
      gapFrom: D1.startUnix,
      offGrid: [],
      priceBasis: null,
    });
  });

  it("finds the longest empty stretch between two bars", () => {
    const db = memDb();
    const stamps = fiveMinuteStamps(D1);
    // Buckets 10..12 and 100..105 are empty: 15 and 30 minutes.
    seed(db, "5m", stamps.filter((_, i) => !(i >= 10 && i <= 12) && !(i >= 100 && i <= 105)));
    const facts = measureSessionDay(db, "NQ", "5m", D1);
    expect(facts.bars).toBe(267);
    expect(facts.gapSecs).toBe(1800);
    expect(facts.gapFrom).toBe(stamps[99]);
  });

  it("counts empty buckets at the open and at the close", () => {
    const stamps = fiveMinuteStamps(D1);
    const lateOpen = memDb();
    seed(lateOpen, "5m", stamps.slice(4));
    expect(measureSessionDay(lateOpen, "NQ", "5m", D1)).toMatchObject({
      gapSecs: 1200,
      gapFrom: D1.startUnix,
    });
    const earlyEnd = memDb();
    seed(earlyEnd, "5m", stamps.slice(0, 270));
    expect(measureSessionDay(earlyEnd, "NQ", "5m", D1)).toMatchObject({
      gapSecs: 1800,
      gapFrom: stamps[269],
    });
  });

  it("reports the whole session for a day with no bars", () => {
    expect(measureSessionDay(memDb(), "NQ", "5m", D1)).toEqual({
      bars: 0,
      volume: 0,
      high: null,
      low: null,
      firstTs: null,
      lastTs: null,
      gapSecs: D1.endUnix - D1.startUnix,
      gapFrom: D1.startUnix,
      offGrid: [],
      priceBasis: null,
    });
  });

  it("takes high, low and volume across the day's bars", () => {
    const db = memDb();
    seed(db, "5m", [D1.startUnix + 300], { high: 5, low: 3, volume: 7 });
    seed(db, "5m", [D1.startUnix + 600], { high: 9, low: 4, volume: 8 });
    expect(measureSessionDay(db, "NQ", "5m", D1)).toMatchObject({ high: 9, low: 3, volume: 15 });
  });

  it("lists stamps off the session grid", () => {
    const db = memDb();
    seed(db, "5m", [D1.startUnix + 300, D1.startUnix + 450, D1.endUnix]);
    expect(measureSessionDay(db, "NQ", "5m", D1).offGrid).toEqual([D1.startUnix + 450]);
    seed(db, "1d", [D1.endUnix - 3600, D1.endUnix]);
    expect(measureSessionDay(db, "NQ", "1d", D1).offGrid).toEqual([D1.endUnix - 3600]);
  });

  it("names the price basis only when every bar carries the same one", () => {
    const stamps = fiveMinuteStamps(D1);
    const db = memDb();
    seed(db, "5m", stamps, { basis: "as_traded" });
    expect(measureSessionDay(db, "NQ", "5m", D1).priceBasis).toBe("as_traded");
    seed(db, "5m", stamps.slice(100, 110), { basis: "back_adjusted" });
    expect(measureSessionDay(db, "NQ", "5m", D1).priceBasis).toBeNull();
    seed(db, "5m", stamps.slice(0, 1), { basis: null });
    expect(measureSessionDay(db, "NQ", "5m", D1).priceBasis).toBeNull();
  });

  it("measures a daily bar as a full day", () => {
    const db = memDb();
    seed(db, "1d", [D1.endUnix], { volume: 500 });
    expect(measureSessionDay(db, "NQ", "1d", D1)).toMatchObject({ bars: 1, volume: 500, gapSecs: 0 });
  });
});

describe("recordAnsweredDays", () => {
  const answer = (timeframe: Timeframe, from: number, to: number, answeredAt = AFTER) => ({
    symbol: "NQ",
    timeframe,
    from,
    to,
    answeredAt,
    dataSource: "Rithmic",
  });

  it("records a day the answer covered whole, with what the cache then holds", () => {
    const db = memDb();
    seed(db, "5m", fiveMinuteStamps(D1).slice(0, 200));
    expect(recordAnsweredDays(db, answer("5m", D1.startUnix, D1.endUnix))).toEqual([D1.label]);
    expect(rowFor(db, "5m", D1)).toMatchObject({
      answered_at: AFTER,
      request_from: D1.startUnix,
      request_to: D1.endUnix,
      contract: "",
      data_source: "Rithmic",
      day_start: D1.startUnix,
      day_end: D1.endUnix,
      bars: 200,
      volume: 2000,
      gap_secs: 76 * 300,
    });
  });

  it("records every day of a span, including one NT8 sent nothing for", () => {
    const db = memDb();
    seed(db, "1d", [D1.endUnix]);
    expect(recordAnsweredDays(db, answer("1d", D1.startUnix, D2.endUnix))).toEqual([
      D1.label,
      D2.label,
    ]);
    expect(rowFor(db, "1d", D1)).toMatchObject({ bars: 1 });
    expect(rowFor(db, "1d", D2)).toMatchObject({ bars: 0 });
  });

  it("records nothing for a window that covers only part of a day", () => {
    const db = memDb();
    expect(recordAnsweredDays(db, answer("5m", D1.startUnix + 300, D1.endUnix))).toEqual([]);
    expect(recordAnsweredDays(db, answer("5m", D1.startUnix, D1.endUnix - 300))).toEqual([]);
    expect(rowFor(db, "5m", D1)).toBeUndefined();
  });

  it("records nothing for a day still open, or closed less than the settle margin ago", () => {
    const db = memDb();
    const window = answer("5m", D1.startUnix, D1.endUnix);
    expect(recordAnsweredDays(db, { ...window, answeredAt: D1.endUnix - 60 })).toEqual([]);
    expect(
      recordAnsweredDays(db, { ...window, answeredAt: D1.endUnix + CLOSE_SETTLE_SECS - 1 }),
    ).toEqual([]);
    expect(
      recordAnsweredDays(db, { ...window, answeredAt: D1.endUnix + CLOSE_SETTLE_SECS }),
    ).toEqual([D1.label]);
  });

  it("replaces the row when NT8 answers for the day again", () => {
    const db = memDb();
    recordAnsweredDays(db, answer("5m", D1.startUnix, D1.endUnix));
    seed(db, "5m", fiveMinuteStamps(D1));
    recordAnsweredDays(db, answer("5m", D1.startUnix, D1.endUnix, AFTER + 60));
    expect(rowFor(db, "5m", D1)).toMatchObject({ answered_at: AFTER + 60, bars: 276, gap_secs: 0 });
  });
});

describe("recordsBeganAt", () => {
  const forget = (db: Database.Database) =>
    db.prepare(`DELETE FROM schema_migrations WHERE name = 'day_records_started'`).run();

  it("is when a new cache was created", () => {
    const before = Math.floor(Date.now() / 1000);
    const at = recordsBeganAt(memDb());
    expect(at).toBeGreaterThanOrEqual(before);
    expect(at).toBeLessThanOrEqual(Math.floor(Date.now() / 1000));
  });

  it("is the first answer of a cache that already holds some, and is then kept", () => {
    const db = memDb();
    recordAnsweredDays(db, {
      symbol: "NQ", timeframe: "5m", from: D1.startUnix, to: D1.endUnix, answeredAt: AFTER,
    });
    recordAnsweredDays(db, {
      symbol: "NQ", timeframe: "5m", from: D2.startUnix, to: D2.endUnix, answeredAt: AFTER + 500,
    });
    forget(db);
    initializeSchema(db);
    expect(recordsBeganAt(db)).toBe(AFTER);
    initializeSchema(db);
    expect(recordsBeganAt(db)).toBe(AFTER);
  });

  it("is 0 without the marker, so no day counts as cached before answers were recorded", () => {
    const db = memDb();
    forget(db);
    expect(recordsBeganAt(db)).toBe(0);
  });
});

describe("answeredWhole", () => {
  it("is false until an answer is recorded, then true", () => {
    const db = memDb();
    expect(answeredWhole(db, "NQ", "5m", D1)).toBe(false);
    recordAnsweredDays(db, {
      symbol: "NQ", timeframe: "5m", from: D1.startUnix, to: D1.endUnix, answeredAt: AFTER,
    });
    expect(answeredWhole(db, "NQ", "5m", D1)).toBe(true);
    expect(answeredWhole(db, "NQ", "15m", D1)).toBe(false);
    expect(answeredWhole(db, "NQ", "5m", D2)).toBe(false);
  });

  it("is false once the day's bounds reach past what was asked", () => {
    const db = memDb();
    recordAnsweredDays(db, {
      symbol: "NQ", timeframe: "5m", from: D1.startUnix, to: D1.endUnix, answeredAt: AFTER,
    });
    expect(answeredWhole(db, "NQ", "5m", { ...D1, endUnix: D1.endUnix - 3600 })).toBe(true);
    expect(answeredWhole(db, "NQ", "5m", { ...D1, endUnix: D1.endUnix + 3600 })).toBe(false);
    expect(answeredWhole(db, "NQ", "5m", { ...D1, startUnix: D1.startUnix - 3600 })).toBe(false);
  });

  it("stops counting a 1d answer once a close time moves the bar outside the day", () => {
    const db = memDb();
    seed(db, "1d", [D1.endUnix]);
    recordAnsweredDays(db, {
      symbol: "NQ", timeframe: "1d", from: D1.startUnix, to: D1.endUnix, answeredAt: AFTER,
    });
    const halfDay = { ...D1, endUnix: D1.endUnix - 4 * 3600 };
    expect(measureSessionDay(db, "NQ", "1d", halfDay).bars).toBe(0);
    expect(answeredWhole(db, "NQ", "1d", halfDay)).toBe(false);
  });

  it("stops counting a 1d answer once the day's open moves: the bar is another session's", () => {
    const db = memDb();
    seed(db, "1d", [D1.endUnix]);
    recordAnsweredDays(db, {
      symbol: "NQ", timeframe: "1d", from: D1.startUnix, to: D1.endUnix, answeredAt: AFTER,
    });
    expect(answeredWhole(db, "NQ", "1d", D1)).toBe(true);
    expect(answeredWhole(db, "NQ", "1d", { ...D1, startUnix: D1.startUnix + 3600 })).toBe(false);
  });

  it("is false once the day's front contract has moved", () => {
    const db = memDb();
    const bars = fiveMinuteStamps(D1).map((timestamp) => ({
      timestamp, open: 1, high: 2, low: 0.5, close: 1.5, volume: 10,
    }));
    ingestCandles("NQ", "5m", bars, db, {
      mode: "day-refill", nowUnix: AFTER, contractForDay: () => "NQ 06-26",
    });
    recordAnsweredDays(db, {
      symbol: "NQ", timeframe: "5m", from: D1.startUnix, to: D1.endUnix, answeredAt: AFTER,
    });
    expect(rowFor(db, "5m", D1)).toMatchObject({ contract: "NQ 06-26", bars: 276 });
    expect(answeredWhole(db, "NQ", "5m", D1)).toBe(true);

    ingestCandles("NQ", "15m", [{ ...bars[2], timestamp: D1.startUnix + 900 }], db, {
      mode: "day-refill", nowUnix: AFTER, contractForDay: () => "NQ 09-26",
    });
    expect(answeredWhole(db, "NQ", "5m", D1)).toBe(false);
  });
});
