import { describe, it, expect } from "vitest";
import Database from "better-sqlite3";
import type { Database as DatabaseType } from "better-sqlite3";
import { initializeSchema } from "../src/db/schema.js";
import { expectedCloseStamps, validateSessionDay } from "../src/core/cache/validator.js";
import { CLOSE_SETTLE_SECS, recordAnsweredDays } from "../src/core/cache/day-records.js";
import type { SessionDay } from "../src/core/sessions/types.js";
import type { Timeframe } from "../src/core/types.js";

// Far-future "now" so EDT and EST fixtures both look like closed sessions.
const NOW_FUTURE = 2_000_000_000;

function makeDb(): DatabaseType {
  const db = new Database(":memory:");
  initializeSchema(db);
  return db;
}

function sd(label: string, startUnix: number, endUnix: number): SessionDay {
  return { label, startUnix, endUnix };
}

// Mirrors the validator's own formula; used to seed full-session
// fixtures programmatically so tests never hardcode unix values.
function generateExpectedStamps(day: SessionDay, tf: Timeframe): number[] {
  const period: Record<Timeframe, number> = {
    "1m": 60, "5m": 300, "15m": 900, "30m": 1800, "1h": 3600, "2h": 7200, "4h": 14400,
    "8h": 28800,
  };
  const p = period[tf];
  const dur = day.endUnix - day.startUnix;
  const full = Math.floor(dur / p);
  const stub = dur % p !== 0;
  const out: number[] = [];
  for (let i = 1; i <= full; i++) out.push(day.startUnix + i * p);
  if (stub) out.push(day.endUnix);
  return out;
}

function insertBar(db: DatabaseType, symbol: string, tf: Timeframe, ts: number, volume = 1): void {
  db.prepare(
    `INSERT OR REPLACE INTO candles (symbol, timeframe, timestamp, open, high, low, close, volume)
     VALUES (?, ?, ?, 1, 1, 1, 1, ?)`,
  ).run(symbol, tf, ts, volume);
}

// A 1d bar NT8 answered for after the close: the bar a day is checked against.
function recordDaily(db: DatabaseType, day: SessionDay, volume: number): void {
  insertBar(db, "NQ", "1d", day.endUnix, volume);
  recordAnsweredDays(db, {
    symbol: "NQ",
    timeframe: "1d",
    from: day.startUnix,
    to: day.endUnix,
    answeredAt: day.endUnix + CLOSE_SETTLE_SECS,
  });
}

function seedFull(db: DatabaseType, symbol: string, tf: Timeframe, day: SessionDay): void {
  for (const t of generateExpectedStamps(day, tf)) insertBar(db, symbol, tf, t);
}

// NT8's answer for the day after its close, without which no day passes.
function answer(db: DatabaseType, tf: Timeframe, day: SessionDay): void {
  recordAnsweredDays(db, {
    symbol: "NQ",
    timeframe: tf,
    from: day.startUnix,
    to: day.endUnix,
    answeredAt: day.endUnix + CLOSE_SETTLE_SECS,
  });
}

// EDT session-day fixture: opens 2026-04-30 18:00 EDT (= 22:00 UTC),
// closes 2026-05-01 17:00 EDT (= 21:00 UTC). 23h exactly.
const EDT_DAY: SessionDay = sd(
  "2026-05-01",
  Date.UTC(2026, 3, 30, 22, 0, 0) / 1000,
  Date.UTC(2026, 4, 1, 21, 0, 0) / 1000,
);

// EST session-day fixture: opens 2026-01-12 18:00 EST (= 23:00 UTC),
// closes 2026-01-13 17:00 EST (= 22:00 UTC). 23h exactly.
const EST_DAY: SessionDay = sd(
  "2026-01-13",
  Date.UTC(2026, 0, 12, 23, 0, 0) / 1000,
  Date.UTC(2026, 0, 13, 22, 0, 0) / 1000,
);

describe("validateSessionDay — full sessions at every timeframe pass", () => {
  for (const tf of ["1m", "5m", "15m", "30m", "1h", "2h", "4h", "8h"] as Timeframe[]) {
    it(`${tf}: full EDT session → ok`, () => {
      const db = makeDb();
      seedFull(db, "NQ", tf, EDT_DAY);
      answer(db, tf, EDT_DAY);
      const r = validateSessionDay(db, "NQ", EDT_DAY, tf, NOW_FUTURE);
      expect(r.status).toBe("ok");
      expect(r.facts?.offGrid).toEqual([]);
      expect(r.facts?.gapSecs).toBe(0);
    });
  }
});

describe("validateSessionDay — EST session", () => {
  it("4h: full EST session → ok", () => {
    const db = makeDb();
    seedFull(db, "NQ", "4h", EST_DAY);
    answer(db, "4h", EST_DAY);
    const r = validateSessionDay(db, "NQ", EST_DAY, "4h", NOW_FUTURE);
    expect(r.status).toBe("ok");
    expect(r.facts?.offGrid).toEqual([]);
  });
});

describe("validateSessionDay — missing bars", () => {
  it("an empty bucket is not a defect by itself: with no 1d bar the day is unverified", () => {
    const db = makeDb();
    for (let i = 1; i <= 5; i++) insertBar(db, "NQ", "4h", EDT_DAY.startUnix + i * 14400);
    answer(db, "4h", EDT_DAY);
    const r = validateSessionDay(db, "NQ", EDT_DAY, "4h", NOW_FUTURE);
    expect(r.status).toBe("ok");
    expect(r.unverified).toBe(true);
    expect(r.facts?.gapSecs).toBe(EDT_DAY.endUnix - (EDT_DAY.startUnix + 5 * 14400));
  });

  it("a missing close-stamp that leaves the day short of its 1d bar → mismatch", () => {
    // For 1h on a 23h session the 23rd full bar lands on the close; it is not a stub.
    const db = makeDb();
    for (let i = 1; i <= 22; i++) insertBar(db, "NQ", "1h", EDT_DAY.startUnix + i * 3600);
    recordDaily(db, EDT_DAY, 23);
    const r = validateSessionDay(db, "NQ", EDT_DAY, "1h", NOW_FUTURE);
    expect(r.status).toBe("mismatch");
    expect(r.note).toContain("short of the 1d bar's 23");
    expect(r.facts?.gapFrom).toBe(EDT_DAY.startUnix + 22 * 3600);
  });
});

describe("validateSessionDay — extra bars", () => {
  it("4h: extra bar at non-boundary timestamp → mismatch, offGrid populated", () => {
    const db = makeDb();
    seedFull(db, "NQ", "4h", EDT_DAY);
    // Insert a bar 5h after open — not a 4h boundary, not the stub.
    const stray = EDT_DAY.startUnix + 5 * 3600;
    insertBar(db, "NQ", "4h", stray);
    recordDaily(db, EDT_DAY, 7);
    const r = validateSessionDay(db, "NQ", EDT_DAY, "4h", NOW_FUTURE);
    expect(r.status).toBe("mismatch");
    expect(r.facts?.offGrid).toEqual([stray]);
    expect(r.note).toContain("off the 4h session grid");
  });
});

describe("validateSessionDay — fully-empty session-day", () => {
  it("4h: zero bars → mismatch", () => {
    const db = makeDb();
    const r = validateSessionDay(db, "NQ", EDT_DAY, "4h", NOW_FUTURE);
    expect(r.status).toBe("mismatch");
    expect(r.facts?.bars).toBe(0);
  });
});

describe("validateSessionDay — in-progress", () => {
  it("endUnix > nowUnix → skipped with reason 'in-progress'", () => {
    const db = makeDb();
    const midSession = EDT_DAY.startUnix + 1000;
    const r = validateSessionDay(db, "NQ", EDT_DAY, "4h", midSession);
    expect(r.status).toBe("skipped");
    expect(r.skipReason).toBe("in-progress");
  });
});

describe("expectedCloseStamps — generic stamp computation", () => {
  it("23h session produces correct bar count at every TF", () => {
    // Synthetic 23h session — any startUnix works because unix seconds
    // are TZ-agnostic; geometry is invariant.
    const day = sd("test", 1_700_000_000, 1_700_000_000 + 82800);
    const counts: Record<Timeframe, number> = {
      "1m": 1380, "5m": 276, "15m": 92, "30m": 46, "1h": 23, "2h": 12, "4h": 6, "8h": 3,
    };
    for (const tf of Object.keys(counts) as Timeframe[]) {
      expect(expectedCloseStamps(day, tf)).toEqual(generateExpectedStamps(day, tf));
      expect(expectedCloseStamps(day, tf).length).toBe(counts[tf]);
    }
  });
});
