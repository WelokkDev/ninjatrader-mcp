import type { Database } from "better-sqlite3";
import defaultDb from "../db/connection.js";
import {
  instrumentOverride,
  learnedInstrument,
  learnedInstruments,
  learnedTemplate,
  overriddenSymbols,
  saveLearnedInstrument,
  type LearnedInstrument,
} from "../core/instruments/catalog.js";
import { INSTRUMENTS, type InstrumentSpec } from "../core/instruments/tick-size.js";
import { learnedTemplateName, templateFromNt8Hours } from "../core/sessions/from-nt8.js";
import { describeHours, recordHoursChange } from "../core/sessions/hours-changes.js";
import { isKnownSymbol, REGISTRY } from "../core/sessions/registry.js";
import type { InstrumentConfig, SessionTemplate } from "../core/sessions/types.js";
import { INSTRUMENT_MASTER_CAP, RECOMPILE, type AddonCaps } from "./caps.js";
import { applySessionCalendar, nt8HoursOf, requestSessionCalendar } from "./calendar-sync.js";
import { registerHelloSync, runHelloSync, type HelloSyncResult } from "./hello-sync.js";
import { getAddonCaps, isConnected, request as bridgeRequest } from "./index.js";
import { isInboundType, type InstrumentMaster } from "./protocol.js";

// Instruments beyond the built-ins come from NinjaTrader's own definition: read
// on first use, saved, and re-read on every hello.

export type InstrumentReady = { ok: true } | { ok: false; error: string };

export interface InstrumentLearnerDeps {
  db: Database;
  request: (type: string, payload: Record<string, unknown>, timeoutMs?: number) => Promise<unknown>;
  isConnected: () => boolean;
  caps: () => AddonCaps;
  now?: () => number;
}

const RESOLVE_TIMEOUT_MS = 20_000; // a cold miss scans NT8's instrument catalog
const ROOT_SYMBOL = /^[A-Za-z0-9][A-Za-z0-9._-]{0,15}$/;
const USD = "UsDollar"; // NT8's Currency enum name

function sessionOverride(symbol: string): InstrumentConfig | undefined {
  return instrumentOverride(symbol)?.config ?? REGISTRY[symbol];
}

function specOverride(symbol: string): InstrumentSpec | undefined {
  return instrumentOverride(symbol)?.spec ?? INSTRUMENTS[symbol];
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function masterProblem(symbol: string, m: InstrumentMaster): string | null {
  if (m.name !== symbol) return `NinjaTrader names this instrument "${m.name}"; use that symbol`;
  if (m.instrumentType !== "Future") {
    return `"${symbol}" is a ${m.instrumentType} in NinjaTrader; only futures are supported`;
  }
  // A point value is read as dollars everywhere it is used.
  if (m.currency !== USD) {
    return `${symbol} is priced in ${m.currency} in NinjaTrader; only US-dollar instruments are supported so far`;
  }
  if (!Number.isFinite(m.tickSize) || m.tickSize <= 0) return `NinjaTrader's tick size for ${symbol} is ${m.tickSize}`;
  if (!Number.isFinite(m.pointValue) || m.pointValue <= 0) {
    return `NinjaTrader's point value for ${symbol} is ${m.pointValue}`;
  }
  if (!m.tradingHours) return `NinjaTrader's definition of ${symbol} names no trading hours`;
  return null;
}

/** Where a built-in or private override disagrees with NT8, as of the last hello. */
const overrideDifferences = new Map<string, string[]>();

export function instrumentDifferences(symbol: string): readonly string[] {
  return overrideDifferences.get(symbol) ?? [];
}

function differencesFromNt8(symbol: string, m: InstrumentMaster): string[] {
  const out: string[] = [];
  const spec = specOverride(symbol);
  if (spec !== undefined) {
    if (spec.tickSize !== m.tickSize) out.push(`tick size ${spec.tickSize} here, ${m.tickSize} in NT8`);
    if (spec.pointValue !== m.pointValue) out.push(`point value ${spec.pointValue} here, ${m.pointValue} in NT8`);
  }
  const config = sessionOverride(symbol);
  if (config !== undefined && config.session.nt8TradingHours !== m.tradingHours) {
    out.push(
      `trading hours '${config.session.nt8TradingHours ?? config.session.name}' here, '${m.tradingHours}' in NT8`,
    );
  }
  return out;
}

export function createInstrumentLearner(deps: InstrumentLearnerDeps) {
  const now = deps.now ?? (() => Math.floor(Date.now() / 1000));
  const inflight = new Map<string, Promise<InstrumentReady>>();

  async function readMaster(symbol: string): Promise<InstrumentMaster | string> {
    const reply = await deps.request("resolve_instrument", { symbol }, RESOLVE_TIMEOUT_MS);
    if (!isInboundType(reply, "resolve_instrument_result")) {
      const t = reply && typeof reply === "object" ? (reply as { type?: unknown }).type : reply;
      throw new Error(`unexpected reply type: ${String(t)}`);
    }
    return reply.master ?? `NinjaTrader has no futures instrument named "${symbol}" (Tools → Instruments lists them)`;
  }

  async function sessionFor(tradingHours: string): Promise<SessionTemplate | string> {
    const stored = learnedTemplate(tradingHours);
    if (stored !== undefined) return stored;
    const res = await requestSessionCalendar(deps.request, {
      tradingHoursTemplate: learnedTemplateName(tradingHours),
      nt8TradingHours: tradingHours,
    });
    const nt8 = nt8HoursOf(res, tradingHours);
    if (nt8 === null) return `the AddOn sent no session rows for NT8 trading hours '${tradingHours}'`;
    const derived = templateFromNt8Hours(nt8);
    if ("error" in derived) return derived.error;
    applySessionCalendar(deps.db, derived.template, res, now());
    return derived.template;
  }

  async function learn(symbol: string): Promise<InstrumentReady> {
    const fail = (error: string): InstrumentReady => ({ ok: false, error });
    if (!deps.isConnected()) {
      return fail(
        `${symbol} is not built in, and NinjaTrader is not connected to read its definition — start NT8 with the McpBridge AddOn and retry`,
      );
    }
    const caps = deps.caps();
    if (caps === undefined) return fail("the AddOn has connected but not sent its hello yet — retry in a moment");
    if (!caps?.includes(INSTRUMENT_MASTER_CAP)) {
      return fail(`${symbol} is not built in, and the connected AddOn cannot send NinjaTrader's instrument definitions — ${RECOMPILE}`);
    }

    let master: InstrumentMaster | string;
    try {
      master = await readMaster(symbol);
    } catch (err) {
      return fail(`could not read NinjaTrader's definition of ${symbol}: ${message(err)}`);
    }
    if (typeof master === "string") return fail(master);
    const problem = masterProblem(symbol, master);
    if (problem !== null) return fail(problem);
    const tradingHours = master.tradingHours!;

    let session: SessionTemplate | null = null;
    if (sessionOverride(symbol) === undefined) {
      let got: SessionTemplate | string;
      try {
        got = await sessionFor(tradingHours);
      } catch (err) {
        return fail(`could not read NinjaTrader's trading hours '${tradingHours}' for ${symbol}: ${message(err)}`);
      }
      if (typeof got === "string") return fail(`${symbol} cannot be used: ${got}`);
      session = got;
    }

    const at = now();
    saveLearnedInstrument({
      symbol,
      instrumentType: master.instrumentType,
      tickSize: master.tickSize,
      pointValue: master.pointValue,
      currency: master.currency,
      tradingHours,
      session,
      learnedAt: at,
      checkedAt: at,
    });
    console.error(
      `[instruments] learned ${symbol} from NinjaTrader: tick ${master.tickSize}, point value ${master.pointValue} ${master.currency}, ` +
        `trading hours '${tradingHours}'` + (session ? ` (${session.timezone})` : " (session from an override)"),
    );
    return { ok: true };
  }

  function ensure(symbol: string): Promise<InstrumentReady> {
    if (isKnownSymbol(symbol)) return Promise.resolve({ ok: true });
    if (!ROOT_SYMBOL.test(symbol)) {
      return Promise.resolve({
        ok: false,
        error: `"${symbol}" is not a futures root symbol (for example NQ, ZN, CL)`,
      });
    }
    const running = inflight.get(symbol);
    if (running !== undefined) return running;
    const p = learn(symbol).finally(() => inflight.delete(symbol));
    inflight.set(symbol, p);
    return p;
  }

  async function checkOne(symbol: string): Promise<void> {
    const master = await readMaster(symbol);
    const stored = learnedInstrument(symbol);
    if (typeof master === "string") {
      overrideDifferences.delete(symbol);
      console.error(
        `[instrument-sync] ${symbol}: ${master}; the ${stored ? "stored" : "built-in"} definition is KEPT`,
      );
      return;
    }

    const differences = differencesFromNt8(symbol, master);
    if (differences.length > 0) {
      overrideDifferences.set(symbol, differences);
      console.error(
        `[instrument-sync] ${symbol}: OVERRIDE DIFFERS from NinjaTrader — ${differences.join("; ")}; the override is used`,
      );
    } else {
      overrideDifferences.delete(symbol);
    }
    if (stored === undefined) return;

    const problem = masterProblem(symbol, master);
    if (problem !== null) {
      console.error(`[instrument-sync] ${symbol}: ${problem}; the stored definition is KEPT`);
      return;
    }
    const next: LearnedInstrument = {
      ...stored,
      instrumentType: master.instrumentType,
      tickSize: master.tickSize,
      pointValue: master.pointValue,
      currency: master.currency,
      checkedAt: now(),
    };
    if (master.tradingHours !== stored.tradingHours) {
      const session = sessionOverride(symbol) === undefined ? await sessionFor(master.tradingHours!) : null;
      if (typeof session === "string") {
        console.error(
          `[instrument-sync] ${symbol}: NinjaTrader moved it to trading hours '${master.tradingHours}', ` +
            `which the server cannot use (${session}); the stored '${stored.tradingHours}' is KEPT`,
        );
      } else {
        if (session !== null && stored.session !== null) {
          recordHoursChange(deps.db, {
            template: session.name,
            symbol,
            changedAt: next.checkedAt,
            before: `'${stored.tradingHours}': ${describeHours(stored.session)}`,
            after: `'${master.tradingHours}': ${describeHours(session)}`,
          });
        }
        next.tradingHours = master.tradingHours!;
        next.session = session;
      }
    }
    const changed = (
      ["instrumentType", "tickSize", "pointValue", "currency", "tradingHours"] as const
    ).filter((k) => next[k] !== stored[k]);
    saveLearnedInstrument(next);
    if (changed.length > 0) {
      console.error(
        `[instrument-sync] ${symbol}: NinjaTrader's definition changed (` +
          changed.map((k) => `${k} ${stored[k]} → ${next[k]}`).join(", ") +
          "); stored definition updated",
      );
    }
  }

  async function refresh(): Promise<HelloSyncResult | null> {
    if (!deps.caps()?.includes(INSTRUMENT_MASTER_CAP)) {
      console.error(
        `[instrument-sync] the connected AddOn sends no instrument definitions, so built-in instruments are ` +
          `not checked against NinjaTrader and new ones cannot be learned — ${RECOMPILE}`,
      );
      return null;
    }
    const symbols = new Set([
      ...Object.keys(REGISTRY),
      ...Object.keys(INSTRUMENTS),
      ...overriddenSymbols(),
      ...learnedInstruments().map((i) => i.symbol),
    ]);
    const result = await runHelloSync({
      label: "instrument-sync",
      requestType: "resolve_instrument",
      items: [...symbols].sort(),
      syncOne: checkOne,
    });
    console.error(
      `[instrument-sync] ${result.synced} instrument(s) checked against NinjaTrader, ` +
        `${overrideDifferences.size} override(s) differ` + (result.failed > 0 ? `, ${result.failed} failed` : ""),
    );
    return result;
  }

  return { ensure, refresh };
}

let defaultLearner: ReturnType<typeof createInstrumentLearner> | null = null;

function learner(): ReturnType<typeof createInstrumentLearner> {
  defaultLearner ??= createInstrumentLearner({
    db: defaultDb,
    request: bridgeRequest,
    isConnected,
    caps: getAddonCaps,
  });
  return defaultLearner;
}

/** Ready to use `symbol`: built in, already learned, or now read from NinjaTrader. */
export function ensureInstrument(symbol: string): Promise<InstrumentReady> {
  return learner().ensure(symbol);
}

export function registerInstrumentSyncOnHello(): void {
  registerHelloSync("instrument-sync", () => learner().refresh());
}
