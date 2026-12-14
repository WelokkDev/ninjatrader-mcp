import { instrumentOverride, learnedInstrument } from "./catalog.js";

// Built-in contract numbers, the same symbol set as ../sessions/registry.ts.
// They win over NinjaTrader's own; any other root's come from NT8 (catalog.ts).
//
// A wrong tickSize refuses on the first bar (prices land off the grid); a wrong
// pointValue silently scales every dollar figure a run reports. That asymmetry
// is why these live in one registry rather than per-spec literals.
export interface InstrumentSpec {
  /** Minimum price increment, in the instrument's quote units. */
  tickSize: number;
  /** Dollars per one full point of price, per contract. */
  pointValue: number;
}

export const INSTRUMENTS: Record<string, Readonly<InstrumentSpec>> = {
  // CME index futures — quoted in index points.
  ES:  { tickSize: 0.25, pointValue: 50 },   // $12.50/tick
  NQ:  { tickSize: 0.25, pointValue: 20 },   // $5.00/tick
  YM:  { tickSize: 1.0,  pointValue: 5 },    // $5.00/tick
  RTY: { tickSize: 0.1,  pointValue: 50 },   // $5.00/tick
  // CME micro index futures — 1/10 of the full-size parent on the same tick
  // grid, so only pointValue carries the divisor.
  MES: { tickSize: 0.25, pointValue: 5 },    // $1.25/tick
  MNQ: { tickSize: 0.25, pointValue: 2 },    // $0.50/tick
  MYM: { tickSize: 1.0,  pointValue: 0.5 },  // $0.50/tick
  M2K: { tickSize: 0.1,  pointValue: 5 },    // $0.50/tick
  // NYMEX energy — quoted in $/barrel; pointValue is the contract's barrels.
  CL:  { tickSize: 0.01, pointValue: 1000 }, // $10.00/tick
  MCL: { tickSize: 0.01, pointValue: 100 },  // $1.00/tick
  // COMEX metals — quoted in $/troy oz; pointValue is the contract's ounces.
  GC:  { tickSize: 0.1,  pointValue: 100 },  // $10.00/tick
  MGC: { tickSize: 0.1,  pointValue: 10 },   // $1.00/tick
  SIL: { tickSize: 0.005, pointValue: 1000 }, // $5.00/tick
  // CME FX — quoted in USD per unit; pointValue is the contract's units.
  M6A: { tickSize: 0.0001, pointValue: 10000 }, // $1.00/tick
  M6E: { tickSize: 0.0001, pointValue: 12500 }, // $1.25/tick
};

export function getInstrument(symbol: string): Readonly<InstrumentSpec> {
  const spec = instrumentOverride(symbol)?.spec ?? INSTRUMENTS[symbol];
  if (spec !== undefined) return spec;
  const learned = learnedInstrument(symbol);
  if (learned !== undefined) return { tickSize: learned.tickSize, pointValue: learned.pointValue };
  throw new Error(
    `No contract spec for symbol "${symbol}": it is not built in and NinjaTrader's definition of it has not been read.`,
  );
}

export function getTickSize(symbol: string): number {
  return getInstrument(symbol).tickSize;
}

export function getPointValue(symbol: string): number {
  return getInstrument(symbol).pointValue;
}
