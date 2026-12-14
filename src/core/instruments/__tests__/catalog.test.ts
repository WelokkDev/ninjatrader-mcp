import { afterEach, beforeEach, describe, expect, it } from "vitest";
import Database from "better-sqlite3";
import { initializeSchema } from "../../../db/schema.js";
import {
  learnedInstrument,
  registerInstrumentOverride,
  saveLearnedInstrument,
  useInstrumentStore,
  type LearnedInstrument,
} from "../catalog.js";
import { getInstrument } from "../tick-size.js";
import { getInstrumentConfig, isKnownSymbol, knownSymbols } from "../../sessions/registry.js";
import { CME_US_INDEX_FUTURES_ETH } from "../../sessions/templates.js";
import type { SessionTemplate } from "../../sessions/types.js";

const RATES: SessionTemplate = {
  name: "nt8:CBOT Interest Rate ETH",
  nt8TradingHours: "CBOT Interest Rate ETH",
  timezone: "America/Chicago",
  spans: [{ openWeekday: 0, openTime: "17:00", closeWeekday: 1, closeTime: "16:00" }],
};

function zn(over: Partial<LearnedInstrument> = {}): LearnedInstrument {
  return {
    symbol: "ZN",
    instrumentType: "Future",
    tickSize: 0.015625,
    pointValue: 1000,
    currency: "UsDollar",
    tradingHours: "CBOT Interest Rate ETH",
    session: RATES,
    learnedAt: 1,
    checkedAt: 1,
    ...over,
  };
}

let db: Database.Database;

beforeEach(() => {
  db = new Database(":memory:");
  initializeSchema(db);
  useInstrumentStore(db);
});

afterEach(() => useInstrumentStore(null));

describe("instrument catalog", () => {
  it("serves a learned instrument's session and contract numbers", () => {
    expect(isKnownSymbol("ZN")).toBe(false);
    saveLearnedInstrument(zn());
    expect(getInstrumentConfig("ZN")).toEqual({
      session: RATES,
      alignment: "session_aligned_with_stubs",
      timestampConvention: "close-stamped",
    });
    expect(getInstrument("ZN")).toEqual({ tickSize: 0.015625, pointValue: 1000 });
    expect(knownSymbols()).toContain("ZN");
  });

  it("reads a definition another process saved", () => {
    saveLearnedInstrument(zn());
    useInstrumentStore(db); // a fresh process: nothing in memory
    expect(learnedInstrument("ZN")?.session).toEqual(RATES);
  });

  it("shares one stored template among the symbols on the same trading hours", () => {
    saveLearnedInstrument(zn());
    saveLearnedInstrument(zn({ symbol: "ZB", tickSize: 0.03125 }));
    const moved: SessionTemplate = { ...RATES, spans: [{ ...RATES.spans[0], closeTime: "15:00" }] };
    saveLearnedInstrument(zn({ session: moved }));
    useInstrumentStore(db);
    expect(learnedInstrument("ZB")?.session).toEqual(moved);
  });

  it("keeps the built-in definition over a learned one", () => {
    saveLearnedInstrument(zn({ symbol: "NQ", tickSize: 0.5, pointValue: 1 }));
    expect(getInstrument("NQ")).toEqual({ tickSize: 0.25, pointValue: 20 });
    expect(getInstrumentConfig("NQ").session).toBe(CME_US_INDEX_FUTURES_ETH);
  });

  it("lets an override win over both", () => {
    saveLearnedInstrument(zn({ symbol: "ZF" }));
    registerInstrumentOverride("ZF", { spec: { tickSize: 0.0078125, pointValue: 1000 } });
    expect(getInstrument("ZF")).toEqual({ tickSize: 0.0078125, pointValue: 1000 });
    expect(getInstrumentConfig("ZF").session).toEqual(RATES);
  });

  it("reads as nothing learned on a cache no hub has migrated yet", () => {
    const old = new Database(":memory:");
    useInstrumentStore(old);
    expect(learnedInstrument("ZN")).toBeUndefined();
    expect(knownSymbols()).toContain("NQ");
  });

  it("does not know a symbol with no session anywhere", () => {
    saveLearnedInstrument(zn({ symbol: "ZT", session: null, tradingHours: "Nothing Stored" }));
    expect(isKnownSymbol("ZT")).toBe(false);
    expect(() => getInstrumentConfig("ZT")).toThrow(/has not been read/);
  });
});
