import type { Database } from "better-sqlite3";
import type { InstrumentConfig, SessionTemplate } from "../sessions/types.js";
import type { InstrumentSpec } from "./tick-size.js";

// What the server knows about each instrument besides its built-ins: overrides
// a private module registers, and definitions learned from NinjaTrader (saved in
// candles.db so cached data stays readable while NT8 is off).

export interface InstrumentOverride {
  config?: InstrumentConfig;
  spec?: InstrumentSpec;
}

const overrides = new Map<string, InstrumentOverride>();

/** Wins over both the built-in tables and NT8's definition. */
export function registerInstrumentOverride(symbol: string, override: InstrumentOverride): void {
  overrides.set(symbol, { ...overrides.get(symbol), ...override });
}

export function instrumentOverride(symbol: string): InstrumentOverride | undefined {
  return overrides.get(symbol);
}

export function overriddenSymbols(): string[] {
  return [...overrides.keys()];
}

export interface LearnedInstrument {
  symbol: string;
  instrumentType: string;
  tickSize: number;
  pointValue: number;
  currency: string;
  /** NT8's trading-hours template name. */
  tradingHours: string;
  /** Null when NT8's hours could not be modelled and an override supplies the session. */
  session: SessionTemplate | null;
  learnedAt: number;
  checkedAt: number;
}

let store: Database | null = null;
let storeHasTables = false;
const learned = new Map<string, LearnedInstrument>();

/** The database learned instruments are read from and saved to; null detaches it. */
export function useInstrumentStore(db: Database | null): void {
  store = db;
  storeHasTables = false;
  learned.clear();
}

// A read-only handle (the tick-lake script's) can open a cache no hub has migrated yet:
// that reads as nothing learned.
function readable(): Database | null {
  if (store === null) return null;
  storeHasTables ||=
    store.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'nt8_instruments'`).get() !==
    undefined;
  return storeHasTables ? store : null;
}

interface LearnedRow {
  symbol: string;
  instrument_type: string;
  tick_size: number;
  point_value: number;
  currency: string;
  trading_hours: string;
  learned_at: number;
  checked_at: number;
  template: string | null;
}

const SELECT_LEARNED = `
  SELECT i.symbol, i.instrument_type, i.tick_size, i.point_value, i.currency, i.trading_hours,
         i.learned_at, i.checked_at, t.template
    FROM nt8_instruments i
    LEFT JOIN nt8_session_templates t ON t.trading_hours = i.trading_hours`;

function fromRow(r: LearnedRow): LearnedInstrument {
  return {
    symbol: r.symbol,
    instrumentType: r.instrument_type,
    tickSize: r.tick_size,
    pointValue: r.point_value,
    currency: r.currency,
    tradingHours: r.trading_hours,
    session: r.template === null ? null : (JSON.parse(r.template) as SessionTemplate),
    learnedAt: r.learned_at,
    checkedAt: r.checked_at,
  };
}

// Read through on a miss: another process sharing candles.db may have learned it.
export function learnedInstrument(symbol: string): LearnedInstrument | undefined {
  const hit = learned.get(symbol);
  const db = readable();
  if (hit !== undefined || db === null) return hit;
  const row = db.prepare(`${SELECT_LEARNED} WHERE i.symbol = ?`).get(symbol) as LearnedRow | undefined;
  if (row === undefined) return undefined;
  const rec = fromRow(row);
  learned.set(symbol, rec);
  return rec;
}

export function learnedInstruments(): LearnedInstrument[] {
  const db = readable();
  if (db === null) return [...learned.values()];
  const rows = db.prepare(`${SELECT_LEARNED} ORDER BY i.symbol`).all() as LearnedRow[];
  for (const r of rows) learned.set(r.symbol, fromRow(r));
  return rows.map((r) => learned.get(r.symbol)!);
}

export function learnedTemplate(tradingHours: string): SessionTemplate | undefined {
  const db = readable();
  if (db === null) {
    for (const rec of learned.values()) {
      if (rec.tradingHours === tradingHours && rec.session !== null) return rec.session;
    }
    return undefined;
  }
  const row = db
    .prepare(`SELECT template FROM nt8_session_templates WHERE trading_hours = ?`)
    .get(tradingHours) as { template: string } | undefined;
  return row === undefined ? undefined : (JSON.parse(row.template) as SessionTemplate);
}

export function learnedTemplates(): SessionTemplate[] {
  const db = readable();
  if (db === null) {
    const byName = new Map<string, SessionTemplate>();
    for (const rec of learned.values()) if (rec.session !== null) byName.set(rec.session.name, rec.session);
    return [...byName.values()];
  }
  const rows = db
    .prepare(`SELECT template FROM nt8_session_templates ORDER BY trading_hours`)
    .all() as Array<{ template: string }>;
  return rows.map((r) => JSON.parse(r.template) as SessionTemplate);
}

/** Saves the template every symbol on these trading hours shares. */
export function saveLearnedTemplate(template: SessionTemplate, checkedAt: number): void {
  const tradingHours = template.nt8TradingHours;
  if (tradingHours === undefined) throw new Error(`learned template ${template.name} names no NT8 trading hours`);
  store
    ?.prepare(
      `INSERT INTO nt8_session_templates (trading_hours, template, checked_at) VALUES (?, ?, ?)
       ON CONFLICT (trading_hours) DO UPDATE SET template = excluded.template, checked_at = excluded.checked_at`,
    )
    .run(tradingHours, JSON.stringify(template), checkedAt);
  for (const rec of learned.values()) {
    if (rec.tradingHours === tradingHours) rec.session = template;
  }
}

export function saveLearnedInstrument(rec: LearnedInstrument): void {
  if (rec.session !== null) saveLearnedTemplate(rec.session, rec.checkedAt);
  store
    ?.prepare(
      `INSERT INTO nt8_instruments
         (symbol, instrument_type, tick_size, point_value, currency, trading_hours, learned_at, checked_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (symbol) DO UPDATE SET
         instrument_type = excluded.instrument_type, tick_size = excluded.tick_size,
         point_value = excluded.point_value, currency = excluded.currency,
         trading_hours = excluded.trading_hours, checked_at = excluded.checked_at`,
    )
    .run(
      rec.symbol, rec.instrumentType, rec.tickSize, rec.pointValue, rec.currency,
      rec.tradingHours, rec.learnedAt, rec.checkedAt,
    );
  learned.set(rec.symbol, { ...rec });
}
