import { describe, it, expect } from "vitest";
import Database from "better-sqlite3";
import { initializeSchema } from "../../../db/schema.js";
import {
  expectedBarCount,
  expectedCloseStamps,
  NOT_ANSWERED_NOTE,
  validateSessionDay,
} from "../validator.js";
import { CLOSE_SETTLE_SECS, recordAnsweredDays } from "../day-records.js";
import type { Timeframe } from "../../types.js";

const unix = (y: number, mo1: number, d: number, h: number): number =>
  Math.floor(Date.UTC(y, mo1 - 1, d, h, 0, 0) / 1000);

// Mon 2026-05-04 session-day (EDT).
const D1 = { label: "2026-05-04", startUnix: unix(2026, 5, 3, 22), endUnix: unix(2026, 5, 4, 21) };
const NOW = unix(2026, 6, 1, 0);

const recordsBegan = (db: Database.Database, at: number) =>
  db.prepare(`UPDATE schema_migrations SET applied_at = ? WHERE name = 'day_records_started'`).run(at);

/** A cache that began recording answers after D1 closed, unless a test says otherwise. */
function memDb() {
  const db = new Database(":memory:");
  initializeSchema(db);
  recordsBegan(db, NOW);
  return db;
}

const insert = (
  db: Database.Database,
  symbol: string,
  tf: Timeframe,
  t: number,
  bar: { high?: number; low?: number; volume?: number; source?: string; basis?: string | null } = {},
): void => {
  db.prepare(
    `INSERT OR REPLACE INTO candles
       (symbol, timeframe, timestamp, open, high, low, close, volume, source, price_basis)
     VALUES (?, ?, ?, 1, ?, ?, 1.5, ?, ?, ?)`,
  ).run(
    symbol, tf, t, bar.high ?? 2, bar.low ?? 0.5, bar.volume ?? 10, bar.source ?? "nt8",
    bar.basis === undefined ? "as_traded" : bar.basis,
  );
};

/** 15m bars for D1 minus the `omit`ted bucket indexes; returns their volume. */
function seed15m(db: Database.Database, symbol: string, omit: readonly number[] = []): number {
  const skip = new Set(omit);
  let volume = 0;
  expectedCloseStamps(D1, "15m").forEach((t, i) => {
    if (skip.has(i)) return;
    insert(db, symbol, "15m", t);
    volume += 10;
  });
  return volume;
}

function answer(db: Database.Database, symbol: string, tf: Timeframe, answeredAt: number): void {
  recordAnsweredDays(db, { symbol, timeframe: tf, from: D1.startUnix, to: D1.endUnix, answeredAt });
}

/** A 1d bar NT8 answered for after the close. */
function recordDaily(
  db: Database.Database,
  symbol: string,
  bar: { high?: number; low?: number; volume: number; basis?: string | null },
): void {
  insert(db, symbol, "1d", D1.endUnix, bar);
  answer(db, symbol, "1d", D1.endUnix + CLOSE_SETTLE_SECS);
}

describe("expectedBarCount at 15s", () => {
  it("counts 5,520 bars for a 23h CME session-day", () => {
    expect(expectedBarCount(D1, "15s")).toBe(5520);
  });
});

describe("validateSessionDay against the day's 1d bar", () => {
  it("passes empty buckets when the day's volume, high and low match its 1d bar", () => {
    const db = memDb();
    const volume = seed15m(db, "M6E", [0, 1, 2, 40]);
    recordDaily(db, "M6E", { volume });
    const r = validateSessionDay(db, "M6E", { ...D1 }, "15m", NOW);
    expect(r.status).toBe("ok");
    expect(r.unverified).toBeUndefined();
    expect(r.facts?.bars).toBe(88);
  });

  it("treats every instrument the same way", () => {
    const db = memDb();
    const volume = seed15m(db, "NQ", [0, 1, 2, 40]);
    recordDaily(db, "NQ", { volume });
    expect(validateSessionDay(db, "NQ", { ...D1 }, "15m", NOW).status).toBe("ok");
  });

  it("absorbs drift between NT8's stores inside the tolerance", () => {
    const db = memDb();
    seed15m(db, "NQ", [0, 1, 2, 40]); // 880
    recordDaily(db, "NQ", { volume: 884 });
    expect(validateSessionDay(db, "NQ", { ...D1 }, "15m", NOW).status).toBe("ok");
  });

  it("fails a day whose volume falls short of its 1d bar", () => {
    const db = memDb();
    seed15m(db, "NQ", [0, 1, 2, 40]); // 880
    recordDaily(db, "NQ", { volume: 920 });
    const r = validateSessionDay(db, "NQ", { ...D1 }, "15m", NOW);
    expect(r.status).toBe("mismatch");
    expect(r.note).toBe("volume 880 is 4.35% short of the 1d bar's 920");
  });

  it("does not fail a day for holding more volume than its 1d bar", () => {
    const db = memDb();
    seed15m(db, "NQ"); // 920
    recordDaily(db, "NQ", { volume: 600 });
    expect(validateSessionDay(db, "NQ", { ...D1 }, "15m", NOW).status).toBe("ok");
  });

  it("fails a day whose high or low does not reach its 1d bar's", () => {
    const db = memDb();
    const volume = seed15m(db, "NQ");
    recordDaily(db, "NQ", { volume, high: 2.25, low: 0.25 });
    const r = validateSessionDay(db, "NQ", { ...D1 }, "15m", NOW);
    expect(r.status).toBe("mismatch");
    expect(r.note).toBe("high 2 is below the 1d bar's 2.25; low 0.5 is above the 1d bar's 0.25");
  });

  it("compares high and low only between as-traded bars: other prices shift at every roll", () => {
    // The 1d bar was fetched after a roll moved the day's back-adjusted prices up by 0.25.
    for (const basis of ["back_adjusted", null]) {
      const db = memDb();
      const volume = seed15m(db, "NQ");
      recordDaily(db, "NQ", { volume, high: 2.25, low: 0.75, basis });
      expect(validateSessionDay(db, "NQ", { ...D1 }, "15m", NOW).status, `1d ${basis}`).toBe("ok");
    }
    const db = memDb();
    expectedCloseStamps(D1, "15m").forEach((t) => insert(db, "NQ", "15m", t, { basis: "back_adjusted" }));
    recordDaily(db, "NQ", { volume: 920, high: 2.25, low: 0.75, basis: "back_adjusted" });
    expect(validateSessionDay(db, "NQ", { ...D1 }, "15m", NOW).status).toBe("ok");
  });

  it("still checks volume whatever the price basis", () => {
    const db = memDb();
    seed15m(db, "NQ", [0, 1, 2, 40]); // 880
    recordDaily(db, "NQ", { volume: 920, basis: "back_adjusted" });
    expect(validateSessionDay(db, "NQ", { ...D1 }, "15m", NOW).note).toBe(
      "volume 880 is 4.35% short of the 1d bar's 920",
    );
  });

  it("tolerates float drift on the high and low", () => {
    const db = memDb();
    const volume = seed15m(db, "NQ");
    insert(db, "NQ", "15m", D1.endUnix, { high: 88.07, low: 0.5, volume: 10 });
    recordDaily(db, "NQ", { volume, high: 88.07000000000001, low: 0.49999999999999994 });
    expect(validateSessionDay(db, "NQ", { ...D1 }, "15m", NOW).status).toBe("ok");
  });

  it("is unverified when NT8 answered for the day and no 1d bar is cached", () => {
    const db = memDb();
    seed15m(db, "NQ", [0, 1, 2, 40]);
    answer(db, "NQ", "15m", D1.endUnix + CLOSE_SETTLE_SECS);
    const r = validateSessionDay(db, "NQ", { ...D1 }, "15m", NOW);
    expect(r.status).toBe("ok");
    expect(r.unverified).toBe(true);
  });

  it("does not verify a day against a 1d bar NT8 has not answered for after the close", () => {
    const db = memDb();
    const volume = seed15m(db, "NQ", [0, 1, 2, 40]);
    answer(db, "NQ", "15m", D1.endUnix + CLOSE_SETTLE_SECS);
    insert(db, "NQ", "1d", D1.endUnix, { volume });
    expect(validateSessionDay(db, "NQ", { ...D1 }, "15m", NOW)).toMatchObject({ status: "ok", unverified: true });

    answer(db, "NQ", "1d", D1.endUnix + 60); // answered, but before the settle margin
    expect(validateSessionDay(db, "NQ", { ...D1 }, "15m", NOW)).toMatchObject({ status: "ok", unverified: true });

    insert(db, "NQ", "1d", D1.endUnix, { volume: volume / 2 }); // fetched mid-session
    expect(validateSessionDay(db, "NQ", { ...D1 }, "15m", NOW)).toMatchObject({ status: "ok", unverified: true });
  });

  it("still fails a day short of a 1d bar NT8 has not answered for: that bar can only understate it", () => {
    const db = memDb();
    seed15m(db, "NQ", [0, 1, 2, 40]); // 880
    insert(db, "NQ", "1d", D1.endUnix, { volume: 920 });
    const r = validateSessionDay(db, "NQ", { ...D1 }, "15m", NOW);
    expect(r.status).toBe("mismatch");
    expect(r.note).toBe("volume 880 is 4.35% short of the 1d bar's 920");
  });

  it("is unverified when NT8 answered for the 1d bar but sent none", () => {
    const db = memDb();
    seed15m(db, "NQ");
    answer(db, "NQ", "15m", D1.endUnix + CLOSE_SETTLE_SECS);
    answer(db, "NQ", "1d", D1.endUnix + CLOSE_SETTLE_SECS);
    expect(validateSessionDay(db, "NQ", { ...D1 }, "15m", NOW).unverified).toBe(true);
  });

  it("never passes an off-grid stamp", () => {
    const db = memDb();
    const volume = seed15m(db, "NQ");
    insert(db, "NQ", "15m", D1.startUnix + 450);
    recordDaily(db, "NQ", { volume: volume + 10 });
    const r = validateSessionDay(db, "NQ", { ...D1 }, "15m", NOW);
    expect(r.status).toBe("mismatch");
    expect(r.facts?.offGrid).toEqual([D1.startUnix + 450]);
  });

  it("does not check an imported day against NT8's 1d bar", () => {
    const db = memDb();
    const all = expectedCloseStamps(D1, "15m");
    for (const t of all.slice(0, 40)) insert(db, "NQ", "15m", t, { source: "import:databento" });
    recordDaily(db, "NQ", { volume: 920 });
    const r = validateSessionDay(db, "NQ", { ...D1 }, "15m", NOW);
    expect(r.status).toBe("ok");
    expect(r.unverified).toBeUndefined();
  });

  it("passes a 1d day only once NT8 has answered for it after the close", () => {
    const db = memDb();
    expect(validateSessionDay(db, "NQ", { ...D1 }, "1d", NOW).status).toBe("mismatch");
    insert(db, "NQ", "1d", D1.endUnix, { volume: 1 }); // as a read during the session leaves it
    expect(validateSessionDay(db, "NQ", { ...D1 }, "1d", NOW)).toMatchObject({
      status: "mismatch",
      note: NOT_ANSWERED_NOTE,
    });
    answer(db, "NQ", "1d", D1.endUnix + CLOSE_SETTLE_SECS);
    const r = validateSessionDay(db, "NQ", { ...D1 }, "1d", NOW);
    expect(r.status).toBe("ok");
    expect(r.unverified).toBeUndefined();
  });
});

describe("validateSessionDay: a day NT8 has not answered for since its close", () => {
  // The last bucket is missing and the day is still within tolerance of its 1d bar.
  function capturedBeforeTheClose(db: Database.Database): void {
    const volume = seed15m(db, "NQ", [91]);
    recordDaily(db, "NQ", { volume: volume + 2 });
  }

  it("fails, though its bars agree with the 1d bar", () => {
    const db = memDb();
    recordsBegan(db, D1.startUnix);
    capturedBeforeTheClose(db);
    expect(validateSessionDay(db, "NQ", { ...D1 }, "15m", NOW)).toMatchObject({
      status: "mismatch",
      note: NOT_ANSWERED_NOTE,
    });
  });

  it("passes if it closed before the cache recorded answers", () => {
    const db = memDb();
    recordsBegan(db, D1.endUnix + 1);
    capturedBeforeTheClose(db);
    const r = validateSessionDay(db, "NQ", { ...D1 }, "15m", NOW);
    expect(r.status).toBe("ok");
    expect(r.unverified).toBeUndefined();
  });

  it("does not pass such a day without a 1d bar NT8 answered for", () => {
    const db = memDb();
    recordsBegan(db, D1.endUnix + 1);
    const volume = seed15m(db, "NQ");
    expect(validateSessionDay(db, "NQ", { ...D1 }, "15m", NOW).note).toBe(NOT_ANSWERED_NOTE);
    insert(db, "NQ", "1d", D1.endUnix, { volume });
    expect(validateSessionDay(db, "NQ", { ...D1 }, "15m", NOW).note).toBe(NOT_ANSWERED_NOTE);
  });
});

describe("validateSessionDay: what NT8 answered for", () => {
  it("marks a day NT8 answered for whole after its close", () => {
    const db = memDb();
    seed15m(db, "NQ");
    expect(validateSessionDay(db, "NQ", { ...D1 }, "15m", NOW).answered).toBeUndefined();
    answer(db, "NQ", "15m", D1.endUnix + CLOSE_SETTLE_SECS);
    expect(validateSessionDay(db, "NQ", { ...D1 }, "15m", NOW).answered).toBe(true);
  });

  it("says an empty day was never fetched when NT8 has not answered for it", () => {
    const r = validateSessionDay(memDb(), "NQ", { ...D1 }, "15m", NOW);
    expect(r.status).toBe("mismatch");
    expect(r.note).toBe(NOT_ANSWERED_NOTE);
  });

  it("says so when NT8's answer for the day held no bars", () => {
    const db = memDb();
    answer(db, "NQ", "15m", D1.endUnix + CLOSE_SETTLE_SECS);
    const r = validateSessionDay(db, "NQ", { ...D1 }, "15m", NOW);
    expect(r.status).toBe("mismatch");
    expect(r.note).toBe("NinjaTrader answered for this day after its close with no bars");
  });
});
