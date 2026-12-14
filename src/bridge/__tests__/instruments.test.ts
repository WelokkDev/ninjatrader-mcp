import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Database from "better-sqlite3";
import { initializeSchema } from "../../db/schema.js";
import { learnedInstrument, useInstrumentStore } from "../../core/instruments/catalog.js";
import { getInstrument, INSTRUMENTS } from "../../core/instruments/tick-size.js";
import { getInstrumentConfig, isKnownSymbol, REGISTRY } from "../../core/sessions/registry.js";
import { sessionDaysOverlapping } from "../../core/sessions/session-day.js";
import { etDayStart } from "../../core/time.js";
import { createGetCandlesHandler } from "../../tools/get-candles.js";
import { INSTRUMENT_MASTER_CAP, type AddonCaps } from "../caps.js";
import { createCandlesResponseHandler } from "../ingest.js";
import { createInstrumentLearner, instrumentDifferences } from "../instruments.js";
import { nt8CalendarDifferences, nt8HoursCheck, syncSessionCalendars } from "../calendar-sync.js";
import { createResolveSessionDaysHandler } from "../../tools/resolve-session-days.js";
import type { CandlesResponseMessage, InstrumentMaster } from "../protocol.js";

const ZN: InstrumentMaster = {
  name: "ZN",
  instrumentType: "Future",
  tickSize: 0.015625,
  pointValue: 1000,
  currency: "UsDollar",
  tradingHours: "CBOT Interest Rate ETH",
};

const BUILT_IN_MASTERS: Record<string, InstrumentMaster> = Object.fromEntries(
  Object.entries(INSTRUMENTS).map(([name, spec]) => [
    name,
    {
      name,
      instrumentType: "Future",
      tickSize: spec.tickSize,
      pointValue: spec.pointValue,
      currency: "UsDollar",
      tradingHours: REGISTRY[name].session.nt8TradingHours ?? null,
    },
  ]),
);

// NT8's shipped "CBOT Interest Rate ETH" and "CBOT Agriculturals ETH".
const SESSIONS: Record<string, SessionRows> = {
  "CBOT Interest Rate ETH": [[0, 1700, 1, 1600, 1], [1, 1700, 2, 1600, 2], [2, 1700, 3, 1600, 3], [3, 1700, 4, 1600, 4], [4, 1700, 5, 1600, 5]],
  "CBOT Agriculturals ETH": [[5, 830, 5, 1205, 0], [0, 1900, 1, 1320, 1], [1, 1900, 2, 1320, 2], [2, 1900, 3, 1320, 3], [3, 1900, 4, 1320, 4], [4, 1900, 5, 1320, 5]],
};

type SessionRows = Array<[number, number, number, number, number]>;

interface FakeNt8 {
  masters: Record<string, InstrumentMaster | undefined>;
  /** NT8's trading hours by name; a name not listed answers with the Globex week. */
  sessions: Record<string, SessionRows>;
  /** Added to the 1d bar's high, to make NT8's daily bar disagree with its intraday bars. */
  dailyHighOffset: number;
  calls: Array<{ type: string; payload: Record<string, unknown> }>;
  request: (type: string, payload: Record<string, unknown>) => Promise<unknown>;
}

function fakeNt8(db: Database.Database, masters: Record<string, InstrumentMaster | undefined>): FakeNt8 {
  const calls: FakeNt8["calls"] = [];
  const ingest = createCandlesResponseHandler(db);
  const fake: FakeNt8 = {
    masters,
    sessions: { ...SESSIONS },
    dailyHighOffset: 0,
    calls,
    request: async (type, payload) => {
      calls.push({ type, payload });
      const head = { v: 1, id: String(calls.length) };
      if (type === "resolve_instrument") {
        const master = fake.masters[payload.symbol as string];
        return {
          ...head, type: "resolve_instrument_result", symbol: payload.symbol, contract: null,
          source: "none", attested: false, tradable: false, rollovers: null, ...(master && { master }),
        };
      }
      if (type === "request_session_calendar") {
        const name = payload.nt8TradingHours as string;
        return {
          ...head, type: "session_calendar_response", template: name,
          holidays: [{ date: "2026-12-25", description: "Christmas" }], partialHolidays: [],
          timeZone: "Central Standard Time", utcOffsetMinutes: -360, observesDst: true,
          sessions: (fake.sessions[name] ?? SESSIONS["CBOT Interest Rate ETH"]).map(([beginDay, beginTime, endDay, endTime, tradingDay]) => ({
            beginDay, beginTime, endDay, endTime, tradingDay,
          })),
        };
      }
      if (type === "request_candles") {
        const symbol = payload.symbol as string;
        const timeframe = payload.timeframe as string;
        const days = sessionDaysOverlapping(
          payload.from as number, payload.to as number, getInstrumentConfig(symbol).session,
        );
        const candles = days.flatMap((day) => {
          const bars = [];
          for (let t = day.startUnix + 900, i = 0; t <= day.endUnix; t += 900, i++) {
            const open = 110 + (i % 7) * ZN.tickSize;
            bars.push({ timestamp: t, open, high: open + 2 * ZN.tickSize, low: open - ZN.tickSize, close: open, volume: 100 });
          }
          if (timeframe === "15m") return bars;
          // A Day bar is its trading date at 00:00 Eastern, as the AddOn sends it.
          return [{
            timestamp: etDayStart(day.label),
            open: bars[0].open,
            high: Math.max(...bars.map((b) => b.high)) + fake.dailyHighOffset,
            low: Math.min(...bars.map((b) => b.low)),
            close: bars[bars.length - 1].close,
            volume: bars.length * 100,
          }];
        });
        const msg = {
          ...head, type: "candles_response", symbol, timeframe, candles,
          dataSource: "Rithmic", priceBasis: "as_traded", contract: `${symbol} 12-26`, rollovers: [],
        } as CandlesResponseMessage;
        ingest(msg, { type, payload });
        return msg;
      }
      throw new Error(`unexpected request ${type}`);
    },
  };
  return fake;
}

let db: Database.Database;
let log: string[];

beforeEach(() => {
  db = new Database(":memory:");
  initializeSchema(db);
  useInstrumentStore(db);
  log = [];
  vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
    log.push(args.map(String).join(" "));
  });
});

afterEach(() => {
  useInstrumentStore(null);
  vi.restoreAllMocks();
});

function learner(nt8: FakeNt8, opts: { connected?: boolean; caps?: AddonCaps } = {}) {
  return createInstrumentLearner({
    db,
    request: nt8.request,
    isConnected: () => opts.connected ?? true,
    caps: () => ("caps" in opts ? opts.caps : [INSTRUMENT_MASTER_CAP]),
    now: () => 1_800_000_000,
  });
}

describe("ensureInstrument", () => {
  it("asks nothing for a built-in symbol", async () => {
    const nt8 = fakeNt8(db, {});
    expect(await learner(nt8).ensure("NQ")).toEqual({ ok: true });
    expect(nt8.calls).toEqual([]);
  });

  it("learns ZN from NinjaTrader once, with its trading hours and holidays", async () => {
    const nt8 = fakeNt8(db, { ZN });
    const l = learner(nt8);
    expect(await l.ensure("ZN")).toEqual({ ok: true });
    expect(getInstrument("ZN")).toEqual({ tickSize: 0.015625, pointValue: 1000 });
    const session = getInstrumentConfig("ZN").session;
    expect(session.name).toBe("nt8:CBOT Interest Rate ETH");
    expect(session.timezone).toBe("America/Chicago");
    const holiday = db
      .prepare("SELECT kind FROM session_calendar WHERE template = ? AND date = '2026-12-25'")
      .get(session.name);
    expect(holiday).toEqual({ kind: "closed" });

    expect(await l.ensure("ZN")).toEqual({ ok: true });
    expect(nt8.calls.map((c) => c.type)).toEqual(["resolve_instrument", "request_session_calendar"]);
  });

  it("reuses stored trading hours for a second symbol on them", async () => {
    const nt8 = fakeNt8(db, { ZN, ZB: { ...ZN, name: "ZB", tickSize: 0.03125 } });
    const l = learner(nt8);
    await l.ensure("ZN");
    expect(await l.ensure("ZB")).toEqual({ ok: true });
    expect(nt8.calls.map((c) => c.type)).toEqual(["resolve_instrument", "request_session_calendar", "resolve_instrument"]);
  });

  it("asks once for concurrent first uses", async () => {
    const nt8 = fakeNt8(db, { ZN });
    const l = learner(nt8);
    const [a, b] = await Promise.all([l.ensure("ZN"), l.ensure("ZN")]);
    expect(a).toEqual({ ok: true });
    expect(b).toEqual({ ok: true });
    expect(nt8.calls.filter((c) => c.type === "resolve_instrument")).toHaveLength(1);
  });

  it.each([
    ["NT8 is not connected", { connected: false }, /NinjaTrader is not connected/],
    ["the hello has not arrived", { caps: undefined }, /not sent its hello yet/],
    ["the AddOn predates instrument definitions", { caps: ["place_order"] }, /cannot send NinjaTrader's instrument definitions — recompile/],
  ])("refuses when %s", async (_why, opts, error) => {
    const nt8 = fakeNt8(db, { ZN });
    expect(await learner(nt8, opts).ensure("ZN")).toEqual({ ok: false, error: expect.stringMatching(error) });
    expect(nt8.calls).toEqual([]);
  });

  it("refuses a root NinjaTrader does not define, and saves nothing", async () => {
    const nt8 = fakeNt8(db, {});
    expect(await learner(nt8).ensure("QQ")).toEqual({
      ok: false,
      error: expect.stringMatching(/NinjaTrader has no futures instrument named "QQ"/),
    });
    expect(learnedInstrument("QQ")).toBeUndefined();
  });

  it("refuses an instrument NinjaTrader prices in another currency", async () => {
    const nt8 = fakeNt8(db, { M6J: { ...ZN, name: "M6J", currency: "JapaneseYen", tradingHours: "CBOT Interest Rate ETH" } });
    expect(await learner(nt8).ensure("M6J")).toEqual({
      ok: false,
      error: "M6J is priced in JapaneseYen in NinjaTrader; only US-dollar instruments are supported so far",
    });
    expect(learnedInstrument("M6J")).toBeUndefined();
    expect(nt8.calls.map((c) => c.type)).toEqual(["resolve_instrument"]);
  });

  it("refuses a differently cased name rather than caching a second copy", async () => {
    const nt8 = fakeNt8(db, { zn: ZN });
    expect(await learner(nt8).ensure("zn")).toEqual({
      ok: false,
      error: 'NinjaTrader names this instrument "ZN"; use that symbol',
    });
  });

  it("refuses a contract name and trading hours the server cannot model", async () => {
    const nt8 = fakeNt8(db, { ZC: { ...ZN, name: "ZC", tradingHours: "CBOT Agriculturals ETH" } });
    const l = learner(nt8);
    expect(await l.ensure("ZN 03-27")).toEqual({ ok: false, error: expect.stringMatching(/not a futures root symbol/) });
    expect(await l.ensure("ZC")).toEqual({
      ok: false,
      error: expect.stringMatching(/^ZC cannot be used: NT8 trading hours 'CBOT Agriculturals ETH': .*trading day Sun/),
    });
    expect(isKnownSymbol("ZC")).toBe(false);
  });
});

describe("instrument sync on hello", () => {
  it("flags a built-in that differs from NinjaTrader, and keeps it", async () => {
    const nt8 = fakeNt8(db, { ...BUILT_IN_MASTERS, NQ: { ...BUILT_IN_MASTERS.NQ, tickSize: 0.5 } });
    const result = await learner(nt8).refresh();
    expect(result).toEqual({ synced: Object.keys(INSTRUMENTS).length, failed: 0 });
    expect(instrumentDifferences("NQ")).toEqual(["tick size 0.25 here, 0.5 in NT8"]);
    expect(instrumentDifferences("ES")).toEqual([]);
    expect(getInstrument("NQ").tickSize).toBe(0.25);
    expect(log.some((l) => l.includes("NQ: OVERRIDE DIFFERS from NinjaTrader — tick size 0.25 here, 0.5 in NT8"))).toBe(true);
  });

  it("updates a learned instrument NinjaTrader has changed", async () => {
    const nt8 = fakeNt8(db, { ...BUILT_IN_MASTERS, ZN });
    const l = learner(nt8);
    await l.ensure("ZN");
    nt8.masters.ZN = { ...ZN, pointValue: 2000 };
    await l.refresh();
    expect(getInstrument("ZN").pointValue).toBe(2000);
    expect(log.some((l) => l.includes("ZN: NinjaTrader's definition changed (pointValue 1000 → 2000)"))).toBe(true);
  });

  it("skips with a recompile note when the AddOn sends no definitions", async () => {
    const nt8 = fakeNt8(db, BUILT_IN_MASTERS);
    expect(await learner(nt8, { caps: ["place_order"] }).refresh()).toBeNull();
    expect(nt8.calls).toEqual([]);
  });
});

describe("a learned instrument end to end", () => {
  it("serves ZN through get_candles, verified against its 1d bar", async () => {
    const nt8 = fakeNt8(db, { ZN });
    const getCandles = createGetCandlesHandler({
      db,
      isConnected: () => true,
      request: nt8.request,
      ensureInstrument: learner(nt8).ensure,
    });
    const res = await getCandles({ symbol: "ZN", timeframe: "15m", start: "2026-11-10", end: "2026-11-10" });
    const body = JSON.parse(res.content[0].text);
    expect(res.isError).toBeFalsy();
    expect(body.count).toBe(92);
    expect(body.data_complete).toBe(true);
    // 17:00 Chicago on Monday 2026-11-09 is 23:00 UTC; the first bar closes 15 minutes later.
    expect(body.candles[0].timestamp).toBe(Date.UTC(2026, 10, 9, 23, 15) / 1000);
    expect(log.some((l) => l.includes("1d reconciled clean for ZN (on the 15m answer): 1 day(s)"))).toBe(true);
  });

  it("flags a 1d bar that disagrees with the intraday answer that follows it", async () => {
    const nt8 = fakeNt8(db, { ZN });
    nt8.dailyHighOffset = ZN.tickSize;
    const getCandles = createGetCandlesHandler({
      db,
      isConnected: () => true,
      request: nt8.request,
      ensureInstrument: learner(nt8).ensure,
    });
    await getCandles({ symbol: "ZN", timeframe: "15m", start: "2026-11-10", end: "2026-11-10" });
    const types = nt8.calls.filter((c) => c.type === "request_candles").map((c) => c.payload.timeframe);
    expect(types).toEqual(["1d", "15m"]);
    expect(log.some((l) => l.includes("1d RECONCILE FAILED for ZN (on the 15m answer): 1/1 day(s)"))).toBe(true);
  });
});

describe("NinjaTrader changes a learned symbol's trading hours", () => {
  const CHANGED_AT = Date.UTC(2026, 10, 20) / 1000;
  const cached = { symbol: "ZN", timeframe: "15m", start: "2026-11-10", end: "2026-11-10" } as const;

  function tools(nt8: FakeNt8) {
    const ensureInstrument = learner(nt8).ensure;
    return {
      getCandles: createGetCandlesHandler({ db, isConnected: () => true, request: nt8.request, ensureInstrument }),
      resolveDays: createResolveSessionDaysHandler({ db, nt8HoursCheck, nt8CalendarDifferences, ensureInstrument }),
    };
  }
  const body = (res: { content: Array<{ text: string }> }) => JSON.parse(res.content[0].text);

  it("opens an hour later: cached days are told so, and their 1d bar is fetched again once", async () => {
    const nt8 = fakeNt8(db, { ZN });
    const { getCandles, resolveDays } = tools(nt8);
    expect(body(await getCandles(cached))).toMatchObject({ count: 92, data_complete: true });

    nt8.sessions["CBOT Interest Rate ETH"] = SESSIONS["CBOT Interest Rate ETH"].map(
      ([beginDay, , endDay, endTime, tradingDay]) => [beginDay, 1800, endDay, endTime, tradingDay],
    );
    await syncSessionCalendars({ db, request: nt8.request, now: () => CHANGED_AT });

    const asked = nt8.calls.length;
    const after = body(await getCandles(cached));
    expect(nt8.calls.slice(asked).map((c) => `${c.type}:${c.payload.timeframe}`)).toEqual(["request_candles:1d"]);
    expect(after).toMatchObject({ count: 88, data_complete: true });
    expect(after.trading_hours_changed.changes).toEqual([
      {
        at: "2026-11-19 18:00:00 America/Chicago",
        before: expect.stringMatching(/^Sun 17:00 → Mon 16:00, .*\(America\/Chicago\)$/),
        after: expect.stringMatching(/^Sun 18:00 → Mon 16:00, /),
      },
    ]);
    expect(body(await resolveDays({ symbol: "ZN", start: "2026-11-10", end: "2026-11-10" } as never)).hoursChanged.changes).toHaveLength(1);

    const again = nt8.calls.length;
    expect(body(await getCandles(cached)).data_complete).toBe(true);
    expect(nt8.calls.length).toBe(again);

    // A day that closed after the change was never under the old hours.
    const later = body(await getCandles({ ...cached, start: "2026-11-24", end: "2026-11-24" }));
    expect(later.data_complete).toBe(true);
    expect(later.trading_hours_changed).toBeUndefined();
  });

  it("is moved to other trading hours: the change is recorded for that symbol", async () => {
    const nt8 = fakeNt8(db, { ...BUILT_IN_MASTERS, ZN });
    nt8.sessions["CBOT Rates Short"] = SESSIONS["CBOT Interest Rate ETH"].map(
      ([beginDay, beginTime, endDay, , tradingDay]) => [beginDay, beginTime, endDay, 1500, tradingDay],
    );
    const l = learner(nt8);
    await l.ensure("ZN");
    nt8.masters.ZN = { ...ZN, tradingHours: "CBOT Rates Short" };
    await l.refresh();

    expect(getInstrumentConfig("ZN").session.name).toBe("nt8:CBOT Rates Short");
    const changes = db.prepare("SELECT template, symbol, before, after FROM nt8_hours_changes").all();
    expect(changes).toEqual([
      {
        template: "nt8:CBOT Rates Short",
        symbol: "ZN",
        before: expect.stringMatching(/^'CBOT Interest Rate ETH': Sun 17:00 → Mon 16:00, /),
        after: expect.stringMatching(/^'CBOT Rates Short': Sun 17:00 → Mon 15:00, /),
      },
    ]);
  });
});
