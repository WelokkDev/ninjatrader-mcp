import {
  CME_FX_FUTURES_ETH,
  CME_US_INDEX_FUTURES_ETH,
  COMEX_METALS_ETH,
  NYMEX_ENERGY_ETH,
} from "./templates.js";
import type { InstrumentConfig } from "./types.js";
import { getInstrument, INSTRUMENTS } from "../instruments/tick-size.js";
import {
  instrumentOverride,
  learnedInstrument,
  learnedInstruments,
  overriddenSymbols,
} from "../instruments/catalog.js";

// Built-in session configs. They win over NinjaTrader's own definition; any
// other futures root is learned from NT8 on first use (bridge/instruments.ts).
// The aggregator does not read this map — callers resolve a config and pass it in.
export const REGISTRY: Record<string, InstrumentConfig> = {
  // CME index futures (and micros)
  ES:  { session: CME_US_INDEX_FUTURES_ETH, alignment: "session_aligned_with_stubs", timestampConvention: "close-stamped" },
  NQ:  { session: CME_US_INDEX_FUTURES_ETH, alignment: "session_aligned_with_stubs", timestampConvention: "close-stamped" },
  YM:  { session: CME_US_INDEX_FUTURES_ETH, alignment: "session_aligned_with_stubs", timestampConvention: "close-stamped" },
  RTY: { session: CME_US_INDEX_FUTURES_ETH, alignment: "session_aligned_with_stubs", timestampConvention: "close-stamped" },
  MES: { session: CME_US_INDEX_FUTURES_ETH, alignment: "session_aligned_with_stubs", timestampConvention: "close-stamped" },
  MNQ: { session: CME_US_INDEX_FUTURES_ETH, alignment: "session_aligned_with_stubs", timestampConvention: "close-stamped" },
  MYM: { session: CME_US_INDEX_FUTURES_ETH, alignment: "session_aligned_with_stubs", timestampConvention: "close-stamped" },
  M2K: { session: CME_US_INDEX_FUTURES_ETH, alignment: "session_aligned_with_stubs", timestampConvention: "close-stamped" },

  // NYMEX energy
  CL:  { session: NYMEX_ENERGY_ETH,         alignment: "session_aligned_with_stubs", timestampConvention: "close-stamped" },
  MCL: { session: NYMEX_ENERGY_ETH,         alignment: "session_aligned_with_stubs", timestampConvention: "close-stamped" },

  // COMEX metals
  GC:  { session: COMEX_METALS_ETH,         alignment: "session_aligned_with_stubs", timestampConvention: "close-stamped" },
  MGC: { session: COMEX_METALS_ETH,         alignment: "session_aligned_with_stubs", timestampConvention: "close-stamped" },
  SIL: { session: COMEX_METALS_ETH,         alignment: "session_aligned_with_stubs", timestampConvention: "close-stamped" },

  // CME FX
  M6A: { session: CME_FX_FUTURES_ETH,       alignment: "session_aligned_with_stubs", timestampConvention: "close-stamped" },
  M6E: { session: CME_FX_FUTURES_ETH,       alignment: "session_aligned_with_stubs", timestampConvention: "close-stamped" },
};

export function getInstrumentConfig(symbol: string): InstrumentConfig {
  const config = instrumentOverride(symbol)?.config ?? REGISTRY[symbol];
  if (config) return config;
  const session = learnedInstrument(symbol)?.session;
  if (session) {
    return { session, alignment: "session_aligned_with_stubs", timestampConvention: "close-stamped" };
  }
  throw new Error(
    `No session config for symbol "${symbol}": it is not built in and NinjaTrader's definition of it has not been read.`,
  );
}

/** Has a session config and a contract spec without asking NT8. */
export function isKnownSymbol(symbol: string): boolean {
  try {
    getInstrumentConfig(symbol);
    getInstrument(symbol);
    return true;
  } catch {
    return false;
  }
}

export function knownSymbols(): string[] {
  const all = new Set([
    ...Object.keys(REGISTRY),
    ...Object.keys(INSTRUMENTS),
    ...overriddenSymbols(),
    ...learnedInstruments().map((i) => i.symbol),
  ]);
  return [...all].filter(isKnownSymbol).sort();
}

export function knownInstrumentConfigs(): Array<[string, InstrumentConfig]> {
  return knownSymbols().map((symbol) => [symbol, getInstrumentConfig(symbol)]);
}
