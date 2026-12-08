import { describe, it, expect, vi } from "vitest";
import Database from "better-sqlite3";
import { initializeSchema } from "../../../db/schema.js";
import { PrefetchManager, type BridgeRequest } from "../prefetch.js";
import { recordContractEvent } from "../contracts.js";
import { recordAnsweredDays } from "../day-records.js";
import { ingestCandles } from "../../../bridge/ingest.js";
import { CME_FX_FUTURES_ETH, CME_US_INDEX_FUTURES_ETH } from "../../sessions/templates.js";
import type { SessionDay } from "../../sessions/types.js";

const unix = (y: number, mo1: number, d: number, h: number): number =>
  Math.floor(Date.UTC(y, mo1 - 1, d, h, 0, 0) / 1000);

const TEMPLATE = CME_US_INDEX_FUTURES_ETH;
const D1: SessionDay = { label: "2026-05-04", startUnix: unix(2026, 5, 3, 22), endUnix: unix(2026, 5, 4, 21) };
const D2: SessionDay = { label: "2026-05-05", startUnix: unix(2026, 5, 4, 22), endUnix: unix(2026, 5, 5, 21) };
const D3: SessionDay = { label: "2026-05-06", startUnix: unix(2026, 5, 5, 22), endUnix: unix(2026, 5, 6, 21) };

// Scripted clock: starts well after D3's close so all fixture days are
// CLOSED, and advances 1s per read so ETA math has real durations.
function makeClock() {
  let t = (D3.endUnix + 3600) * 1000;
  return () => (t += 1000);
}

function memDb() {
  const db = new Database(":memory:");
  initializeSchema(db);
  return db;
}

function seed15m(db: Database.Database, day: SessionDay): void {
  const stmt = db.prepare(
    `INSERT OR REPLACE INTO candles (symbol, timeframe, timestamp, open, high, low, close, volume)
     VALUES ('NQ', '15m', ?, 1, 2, 0.5, 1.5, 10)`,
  );
  for (let t = day.startUnix + 900; t <= day.endUnix; t += 900) stmt.run(t);
}

/** A request fake that "heals" like the real candles_response handler:
 *  when it resolves, the day's bars are already in the cache. */
function healingRequest(db: Database.Database): BridgeRequest {
  return async (_type, payload) => {
    const from = payload.from as number;
    const to = payload.to as number;
    seed15m(db, { label: "?", startUnix: from, endUnix: to });
    return {};
  };
}

/** Manually-released request fake for ordering/cancellation tests. */
function deferredRequest() {
  const calls: Array<{ payload: Record<string, unknown>; release: (heal?: () => void) => void; reject: (e: Error) => void }> = [];
  const request: BridgeRequest = (_type, payload) =>
    new Promise((resolve, reject) => {
      calls.push({
        payload,
        release: (heal) => {
          heal?.();
          resolve({});
        },
        reject,
      });
    });
  return { request, calls };
}

const flush = () => new Promise((r) => setTimeout(r, 0));

// A job also asks for its days' 1d bars; `manager` hides those so a test's fake sees its own timeframe.
const intraday =
  (request: BridgeRequest): BridgeRequest =>
  (type, payload, timeoutMs) =>
    payload.timeframe === "1d" ? Promise.resolve({}) : request(type, payload, timeoutMs);

function managerSeeingDaily(db: Database.Database, request: BridgeRequest, connected = true) {
  return new PrefetchManager({
    db,
    isConnected: () => connected,
    request,
    nowMs: makeClock(),
  });
}

function manager(db: Database.Database, request: BridgeRequest, connected = true) {
  return managerSeeingDaily(db, intraday(request), connected);
}

describe("PrefetchManager single-flight scheduling", () => {
  it("runs scheduled requests strictly one at a time", async () => {
    const db = memDb();
    const { request, calls } = deferredRequest();
    const m = manager(db, request);

    const p1 = m.scheduledRequest("request_candles", { tag: 1 });
    const p2 = m.scheduledRequest("request_candles", { tag: 2 });
    await flush();
    expect(calls).toHaveLength(1);
    expect(calls[0].payload.tag).toBe(1);

    calls[0].release();
    await p1;
    await flush();
    expect(calls).toHaveLength(2);
    expect(calls[1].payload.tag).toBe(2);
    calls[1].release();
    await p2;
  });

  it("foreground requests jump ahead of queued background days", async () => {
    const db = memDb();
    const { request, calls } = deferredRequest();
    const m = manager(db, request);

    const started = m.startJob({ symbol: "NQ", rawTimeframe: "15m", days: [D1, D2], template: TEMPLATE });
    if ("error" in started) throw new Error(started.error);
    await flush();
    expect(calls).toHaveLength(1); // D1 in flight, D2 queued

    const fg = m.scheduledRequest("request_candles", { tag: "fg" });
    calls[0].release(() => seed15m(db, D1));
    await flush();
    // Foreground beat the queued D2.
    expect(calls[1].payload.tag).toBe("fg");
    calls[1].release();
    await fg;
    await flush();
    expect(calls[2].payload.from).toBe(D2.startUnix);
    calls[2].release(() => seed15m(db, D2));
    await m.whenSettled(started.job.jobId);
  });
});

describe("PrefetchManager jobs", () => {
  it("re-classifies at execute time: a day completed while queued is not refetched", async () => {
    const db = memDb();
    const { request, calls } = deferredRequest();
    const m = manager(db, request);

    const started = m.startJob({ symbol: "NQ", rawTimeframe: "15m", days: [D1, D2], template: TEMPLATE });
    if ("error" in started) throw new Error(started.error);
    await flush();
    expect(calls).toHaveLength(1); // D1 in flight, D2 queued

    // A hi-lane inline fill completes D2 while it waits its turn.
    seed15m(db, D2);

    calls[0].release(() => seed15m(db, D1));
    await m.whenSettled(started.job.jobId);
    // D2 must NOT have been refetched — its fetch would be pure churn and,
    // under day-refill ingest, could downgrade the day on a degraded response.
    expect(calls).toHaveLength(1);
    const after = m.status(started.job.jobId);
    if ("error" in after) throw new Error(after.error);
    expect(after.job.state).toBe("completed");
    // Skipped-as-already-complete days must not inflate the fetched count —
    // operators reconcile `fetched` against actual bridge round-trips.
    expect(after.job).toMatchObject({ fetched: 1, alreadyComplete: 1 });
  });

  it("skips a queued day completed under ADJUSTED geometry while it waited (no refetch, no false failure)", async () => {
    const db = memDb();
    // D2 is a declared-but-untimed early-close day.
    db.prepare(
      `INSERT INTO session_calendar (template, date, kind, source)
       VALUES ('cme_us_index_futures_eth', '2026-05-05', 'modified', 'nt8')`,
    ).run();
    const { request, calls } = deferredRequest();
    const m = manager(db, request);

    const started = m.startJob({ symbol: "NQ", rawTimeframe: "15m", days: [D1, D2], template: TEMPLATE });
    if ("error" in started) throw new Error(started.error);
    await flush();
    expect(calls).toHaveLength(1); // D1 in flight, D2 queued

    // While D2 waits, an inline fill completes it and a calendar sync records
    // the 13:00 close — the cache is complete under the ADJUSTED geometry.
    const trimmedEnd = D2.startUnix + 76 * 900;
    seed15m(db, { label: "trim", startUnix: D2.startUnix, endUnix: trimmedEnd });
    const { recordNt8Close } = await import("../../sessions/calendar.js");
    recordNt8Close(db, "cme_us_index_futures_eth", "2026-05-05", "13:00");

    calls[0].release(() => seed15m(db, D1));
    await flush();
    if (calls.length > 1) calls[1].release();
    await m.whenSettled(started.job.jobId);

    // Classifying D2 with its frozen template-close geometry would refetch
    // it and then mark it FAILED.
    expect(calls).toHaveLength(1);
    const after = m.status(started.job.jobId);
    if ("error" in after) throw new Error(after.error);
    expect(after.job.state).toBe("completed");
  });

  it("verifies a FETCHED day against current geometry when its close was recorded while queued", async () => {
    const db = memDb();
    db.prepare(
      `INSERT INTO session_calendar (template, date, kind, source)
       VALUES ('cme_us_index_futures_eth', '2026-05-05', 'modified', 'nt8')`,
    ).run();
    const { request, calls } = deferredRequest();
    const m = manager(db, request);

    const started = m.startJob({ symbol: "NQ", rawTimeframe: "15m", days: [D1, D2], template: TEMPLATE });
    if ("error" in started) throw new Error(started.error);
    await flush();
    expect(calls).toHaveLength(1); // D1 in flight, D2 queued

    // The close is recorded while D2 waits — but its 15m cache stays EMPTY,
    // so the pre-fire re-classify still (correctly) fetches it.
    const { recordNt8Close } = await import("../../sessions/calendar.js");
    recordNt8Close(db, "cme_us_index_futures_eth", "2026-05-05", "13:00");

    calls[0].release(() => seed15m(db, D1));
    await flush();
    expect(calls).toHaveLength(2); // D2's fetch fired
    // NT8 returns the trimmed session (76 × 15m through 13:00 EDT).
    calls[1].release(() =>
      seed15m(db, { label: "trim", startUnix: D2.startUnix, endUnix: D2.startUnix + 76 * 900 }),
    );
    await m.whenSettled(started.job.jobId);

    // Verifying against the frozen template-close window would call the
    // complete day 'partial' and mark it failed.
    const after = m.status(started.job.jobId);
    if ("error" in after) throw new Error(after.error);
    expect(after.job.state).toBe("completed");
    expect(after.job).toMatchObject({ fetched: 2, failed: 0 });
  });

  it("fetches days, verifies the cache actually filled, and completes", async () => {
    const db = memDb();
    const m = manager(db, healingRequest(db));
    const started = m.startJob({ symbol: "NQ", rawTimeframe: "15m", days: [D1, D2], template: TEMPLATE });
    if ("error" in started) throw new Error(started.error);
    expect(started.job.state).toBe("running");
    expect(started.job.daysTotal).toBe(2);
    expect(started.job.expectedBarsToFetch).toBe(184); // 92 × 2

    await m.whenSettled(started.job.jobId);
    const status = m.status(started.job.jobId);
    if ("error" in status) throw new Error(status.error);
    expect(status.job).toMatchObject({
      state: "completed",
      fetched: 2,
      failed: 0,
      pending: 0,
    });
    expect(status.job.finishedAt).not.toBeNull();
  });

  it("marks a day failed when the response lands but the cache stays empty", async () => {
    const db = memDb();
    const m = manager(db, async () => ({})); // resolves, heals nothing
    const started = m.startJob({ symbol: "NQ", rawTimeframe: "15m", days: [D1], template: TEMPLATE });
    if ("error" in started) throw new Error(started.error);
    await m.whenSettled(started.job.jobId);
    const status = m.status(started.job.jobId);
    if ("error" in status) throw new Error(status.error);
    expect(status.job.state).toBe("completed_with_failures");
    expect(status.job.failures[0].day).toBe("2026-05-04");
    expect(status.job.failures[0].error).toMatch(/still empty/);
  });

  it("isolates a rejected day while the rest succeed", async () => {
    const db = memDb();
    const heal = healingRequest(db);
    const m = manager(db, async (type, payload, timeoutMs) => {
      if (payload.from === D2.startUnix) throw new Error("boom");
      return heal(type, payload, timeoutMs);
    });
    const started = m.startJob({ symbol: "NQ", rawTimeframe: "15m", days: [D1, D2, D3], template: TEMPLATE });
    if ("error" in started) throw new Error(started.error);
    await m.whenSettled(started.job.jobId);
    const status = m.status(started.job.jobId);
    if ("error" in status) throw new Error(status.error);
    expect(status.job).toMatchObject({ state: "completed_with_failures", fetched: 2, failed: 1 });
    expect(status.job.failures).toEqual([{ day: "2026-05-05", error: "boom" }]);
  });

  it("skips already-complete days without issuing requests", async () => {
    const db = memDb();
    seed15m(db, D1);
    let requests = 0;
    const heal = healingRequest(db);
    const m = manager(db, (t, p, ms) => {
      requests++;
      return heal(t, p, ms);
    });
    const started = m.startJob({ symbol: "NQ", rawTimeframe: "15m", days: [D1, D2], template: TEMPLATE });
    if ("error" in started) throw new Error(started.error);
    expect(started.job.alreadyComplete).toBe(1);
    await m.whenSettled(started.job.jobId);
    expect(requests).toBe(1);
  });

  it("completes instantly when every day is already cached", async () => {
    const db = memDb();
    seed15m(db, D1);
    const m = manager(db, healingRequest(db));
    const started = m.startJob({ symbol: "NQ", rawTimeframe: "15m", days: [D1], template: TEMPLATE });
    if ("error" in started) throw new Error(started.error);
    expect(started.job.state).toBe("completed");
    await m.whenSettled(started.job.jobId); // resolves immediately
  });

  it("refuses to start when NinjaTrader is disconnected", () => {
    const db = memDb();
    const m = manager(db, healingRequest(db), false);
    const started = m.startJob({ symbol: "NQ", rawTimeframe: "15m", days: [D1], template: TEMPLATE });
    expect(started).toMatchObject({ error: expect.stringMatching(/not connected/i) });
  });

  it("guards against overlapping jobs on the same days", async () => {
    const db = memDb();
    const { request, calls } = deferredRequest();
    const m = manager(db, request);
    const a = m.startJob({ symbol: "NQ", rawTimeframe: "15m", days: [D1, D2], template: TEMPLATE });
    if ("error" in a) throw new Error(a.error);
    const b = m.startJob({ symbol: "NQ", rawTimeframe: "15m", days: [D2, D3], template: TEMPLATE });
    expect(b).toMatchObject({ error: expect.stringMatching(a.job.jobId) });
    // Drain so nothing leaks between tests.
    await flush();
    calls[0].release(() => seed15m(db, D1));
    await flush();
    calls[1].release(() => seed15m(db, D2));
    await m.whenSettled(a.job.jobId);
  });

  it("cancel stops pending days without touching the bridge again", async () => {
    const db = memDb();
    const { request, calls } = deferredRequest();
    const m = manager(db, request);
    const started = m.startJob({ symbol: "NQ", rawTimeframe: "15m", days: [D1, D2, D3], template: TEMPLATE });
    if ("error" in started) throw new Error(started.error);
    await flush();

    const cancelled = m.cancel(started.job.jobId);
    expect("error" in cancelled).toBe(false);

    calls[0].release(() => seed15m(db, D1)); // in-flight day completes honestly
    await m.whenSettled(started.job.jobId);

    expect(calls).toHaveLength(1); // D2/D3 never hit the bridge
    const status = m.status(started.job.jobId);
    if ("error" in status) throw new Error(status.error);
    expect(status.job).toMatchObject({ state: "cancelled", fetched: 1, cancelled: 2 });
  });

  it("counts a job as running until its in-flight day drains, cancelled or not", async () => {
    const db = memDb();
    const { request, calls } = deferredRequest();
    const m = manager(db, request);
    expect(m.hasRunningJob()).toBe(false);
    const started = m.startJob({ symbol: "NQ", rawTimeframe: "15m", days: [D1, D2], template: TEMPLATE });
    if ("error" in started) throw new Error(started.error);
    await flush();
    expect(m.hasRunningJob()).toBe(true);
    m.cancel(started.job.jobId);
    expect(m.hasRunningJob()).toBe(true);
    calls[0].release(() => seed15m(db, D1));
    await m.whenSettled(started.job.jobId);
    expect(m.hasRunningJob()).toBe(false);
  });

  it("reports an ETA once at least one day has been timed", async () => {
    const db = memDb();
    const { request, calls } = deferredRequest();
    const m = manager(db, request);
    const started = m.startJob({ symbol: "NQ", rawTimeframe: "15m", days: [D1, D2], template: TEMPLATE });
    if ("error" in started) throw new Error(started.error);
    await flush();
    expect(started.job.etaSecs).toBeNull(); // nothing timed yet

    calls[0].release(() => seed15m(db, D1));
    await flush();
    const status = m.status(started.job.jobId);
    if ("error" in status) throw new Error(status.error);
    expect(status.job.etaSecs).toBeGreaterThan(0);

    calls[1].release(() => seed15m(db, D2));
    await m.whenSettled(started.job.jobId);
  });

  it("fails a declared half-day with no close time, and says why", async () => {
    const db = memDb();
    db.prepare(
      `INSERT INTO session_calendar (template, date, kind, source)
       VALUES ('cme_us_index_futures_eth', '2026-05-04', 'modified', 'nt8')`,
    ).run();
    // NT8 returns a clean 13:00-EDT-trimmed session (76 x 15m).
    const trimmedEnd = D1.startUnix + 76 * 900;
    const m = manager(db, async (_type, payload) => {
      seed15m(db, {
        label: "trim",
        startUnix: payload.from as number,
        endUnix: trimmedEnd,
      });
      return {};
    });
    const started = m.startJob({ symbol: "NQ", rawTimeframe: "15m", days: [D1], template: TEMPLATE });
    if ("error" in started) throw new Error(started.error);
    await m.whenSettled(started.job.jobId);

    const status = m.status(started.job.jobId);
    if ("error" in status) throw new Error(status.error);
    expect(status.job).toMatchObject({ state: "completed_with_failures", fetched: 0, failed: 1 });
    expect(status.job.failures[0].error).toMatch(/declared half-day with no close time/);
  });

  it("never prunes a cancelled job while its day-tasks are still draining", async () => {
    const db = memDb();
    seed15m(db, D3); // for cheap instant-complete filler jobs
    const { request, calls } = deferredRequest();
    const m = manager(db, request);

    const a = m.startJob({ symbol: "NQ", rawTimeframe: "15m", days: [D1, D2], template: TEMPLATE });
    if ("error" in a) throw new Error(a.error);
    await flush();
    m.cancel(a.job.jobId); // terminal-by-state, but D1 in flight / D2 queued

    // Flood the retention window with terminal jobs (each instant-complete).
    for (let i = 0; i < 25; i++) {
      const filler = m.startJob({ symbol: "NQ", rawTimeframe: "15m", days: [D3], template: TEMPLATE });
      if ("error" in filler) throw new Error(filler.error);
    }

    // The draining cancelled job must still be visible and awaitable.
    const status = m.status(a.job.jobId);
    expect("error" in status).toBe(false);

    calls[0].release(() => seed15m(db, D1));
    await m.whenSettled(a.job.jobId); // must not hang
    // Once settled the job becomes legitimately prunable (retention cap);
    // if still retained, it must read cancelled.
    const done = m.status(a.job.jobId);
    if (!("error" in done)) expect(done.job.state).toBe("cancelled");
  });

  it("status without a jobId lists jobs, newest first; unknown ids error", async () => {
    const db = memDb();
    const m = manager(db, healingRequest(db));
    const a = m.startJob({ symbol: "NQ", rawTimeframe: "15m", days: [D1], template: TEMPLATE });
    if ("error" in a) throw new Error(a.error);
    await m.whenSettled(a.job.jobId);
    const b = m.startJob({ symbol: "NQ", rawTimeframe: "15m", days: [D2], template: TEMPLATE });
    if ("error" in b) throw new Error(b.error);
    await m.whenSettled(b.job.jobId);

    const all = m.status();
    expect(all.jobs.map((j) => j.jobId)).toEqual([b.job.jobId, a.job.jobId]);

    expect(m.status("pf-nope")).toMatchObject({ error: expect.stringMatching(/unknown/i) });
  });
});

describe("the daily bar a day is verified against", () => {
  // NT8 for a thin symbol: four empty 15m buckets, and a 1d bar matching each day's volume.
  function thinFake(db: Database.Database) {
    const calls: Array<Record<string, unknown>> = [];
    const bar = db.prepare(
      `INSERT OR REPLACE INTO candles (symbol, timeframe, timestamp, open, high, low, close, volume)
       VALUES ('M6E', ?, ?, 1, 2, 0.5, 1.5, ?)`,
    );
    const request: BridgeRequest = async (_type, payload) => {
      calls.push(payload);
      const from = payload.from as number;
      const to = payload.to as number;
      if (payload.timeframe === "1d") {
        for (const d of [D1, D2, D3]) if (d.endUnix > from && d.endUnix <= to) bar.run("1d", d.endUnix, 880);
        recordAnsweredDays(db, {
          symbol: "M6E", timeframe: "1d", from, to, answeredAt: D3.endUnix + 3600, dataSource: "Rithmic",
        });
      } else {
        for (let t = from + 900, i = 0; t <= to; t += 900, i++) {
          if (![0, 1, 2, 40].includes(i)) bar.run("15m", t, 10);
        }
      }
      return {};
    };
    return { request, calls };
  }

  it("is fetched once for the whole job, ahead of the first day's own bars", async () => {
    const db = memDb();
    const { request, calls } = thinFake(db);
    const m = managerSeeingDaily(db, request);
    const res = m.startJob({ symbol: "M6E", rawTimeframe: "15m", days: [D1, D2], template: CME_FX_FUTURES_ETH });
    if ("error" in res) throw new Error(res.error);
    await m.whenSettled(res.job.jobId);

    expect(m.status(res.job.jobId)).toMatchObject({
      job: { state: "completed", fetched: 2, failed: 0 },
    });
    expect(calls.map((c) => [c.timeframe, c.from, c.to])).toEqual([
      ["1d", D1.startUnix, D2.endUnix],
      ["15m", D1.startUnix, D1.endUnix],
      ["15m", D2.startUnix, D2.endUnix],
    ]);
  });

  it("is fetched once for a job on an instrument judged by its bars", async () => {
    const db = memDb();
    const calls: Array<Record<string, unknown>> = [];
    const heal = healingRequest(db);
    const m = managerSeeingDaily(db, async (type, payload, timeoutMs) => {
      calls.push(payload);
      if (payload.timeframe !== "1d") return heal(type, payload, timeoutMs);
      recordAnsweredDays(db, {
        symbol: "NQ",
        timeframe: "1d",
        from: payload.from as number,
        to: payload.to as number,
        answeredAt: D3.endUnix + 3600,
        dataSource: "Rithmic",
      });
      return {};
    });
    const res = m.startJob({ symbol: "NQ", rawTimeframe: "15m", days: [D1, D2], template: TEMPLATE });
    if ("error" in res) throw new Error(res.error);
    await m.whenSettled(res.job.jobId);

    expect(m.status(res.job.jobId)).toMatchObject({ job: { state: "completed", fetched: 2 } });
    expect(calls.map((c) => [c.timeframe, c.from, c.to])).toEqual([
      ["1d", D1.startUnix, D2.endUnix],
      ["15m", D1.startUnix, D1.endUnix],
      ["15m", D2.startUnix, D2.endUnix],
    ]);
  });

  it("stops at a cancel that lands while the daily bar is being fetched", async () => {
    const db = memDb();
    const bar = db.prepare(
      `INSERT INTO candles (symbol, timeframe, timestamp, open, high, low, close, volume)
       VALUES ('M6E', '15m', ?, 1, 2, 0.5, 1.5, 10)`,
    );
    for (let t = D1.startUnix + 900, i = 0; t <= D1.endUnix; t += 900, i++) {
      if (![0, 1, 2, 40].includes(i)) bar.run(t);
    }
    const { request, calls } = deferredRequest();
    const m = managerSeeingDaily(db, request);
    const res = m.startJob({ symbol: "M6E", rawTimeframe: "15m", days: [D1], template: CME_FX_FUTURES_ETH });
    if ("error" in res) throw new Error(res.error);
    await flush();
    expect(calls.map((c) => c.payload.timeframe)).toEqual(["1d"]);

    m.cancel(res.job.jobId);
    calls[0].release();
    await m.whenSettled(res.job.jobId);

    expect(calls).toHaveLength(1);
    expect(m.status(res.job.jobId)).toMatchObject({ job: { state: "cancelled", cancelled: 1 } });
  });
});

describe("PrefetchManager fairness across owners", () => {
  it("serves background days round-robin across owners, FIFO within one", async () => {
    const db = memDb();
    const { request, calls } = deferredRequest();
    const m = manager(db, request);

    const a = m.startJob({ symbol: "NQ", rawTimeframe: "15m", days: [D1, D2], template: TEMPLATE, owner: "mcp:a" });
    const b = m.startJob({ symbol: "NQ", rawTimeframe: "15m", days: [D3], template: TEMPLATE, owner: "mcp:b" });
    if ("error" in a || "error" in b) throw new Error("start failed");
    await flush();
    expect(calls).toHaveLength(1);
    expect(calls[0].payload.from).toBe(D1.startUnix);

    calls[0].release(() => seed15m(db, D1));
    await flush();
    expect(calls[1].payload.from).toBe(D3.startUnix);

    calls[1].release(() => seed15m(db, D3));
    await flush();
    expect(calls[2].payload.from).toBe(D2.startUnix);
    calls[2].release(() => seed15m(db, D2));
    await m.whenSettled(a.job.jobId);
    await m.whenSettled(b.job.jobId);
    expect(m.status(a.job.jobId)).toMatchObject({ job: { owner: "mcp:a", state: "completed" } });
    expect(m.status(b.job.jobId)).toMatchObject({ job: { owner: "mcp:b", state: "completed" } });
  });

  it("serves lanes in arrival order, an owner-less lane included", async () => {
    const db = memDb();
    const { request, calls } = deferredRequest();
    const m = manager(db, request);
    const fg = m.scheduledRequest("request_candles", { tag: "fg" });
    m.startJob({ symbol: "ES", rawTimeframe: "15m", days: [D1], template: TEMPLATE });
    m.startJob({ symbol: "NQ", rawTimeframe: "15m", days: [D1], template: TEMPLATE, owner: "mcp:a" });
    calls[0].release();
    await fg;
    await flush();
    expect(calls[1].payload.symbol).toBe("ES");
  });

  it("passes a drained lane's turn to the next owner, not back to the oldest", async () => {
    const db = memDb();
    const { request, calls } = deferredRequest();
    const m = manager(db, request);
    m.startJob({ symbol: "NQ", rawTimeframe: "15m", days: [D1, D2], template: TEMPLATE, owner: "mcp:a" });
    m.startJob({ symbol: "ES", rawTimeframe: "15m", days: [D1], template: TEMPLATE, owner: "mcp:b" });
    m.startJob({ symbol: "YM", rawTimeframe: "15m", days: [D1], template: TEMPLATE, owner: "mcp:c" });
    for (let i = 0; i < 3; i++) {
      await flush();
      calls[i].release();
    }
    await flush();
    expect(calls.map((c) => c.payload.symbol)).toEqual(["NQ", "ES", "YM", "NQ"]);
  });

  it("sends an owner that queues more while its last day is in flight to the back", async () => {
    const db = memDb();
    const { request, calls } = deferredRequest();
    const m = manager(db, request);
    m.startJob({ symbol: "NQ", rawTimeframe: "15m", days: [D1, D2], template: TEMPLATE, owner: "mcp:a" });
    m.startJob({ symbol: "ES", rawTimeframe: "15m", days: [D1], template: TEMPLATE, owner: "mcp:b" });
    await flush();
    calls[0].release();
    await flush();
    m.startJob({ symbol: "ES", rawTimeframe: "15m", days: [D2], template: TEMPLATE, owner: "mcp:b" });
    for (let i = 1; i < 3; i++) {
      calls[i].release();
      await flush();
    }
    expect(calls.map((c) => c.payload.symbol)).toEqual(["NQ", "ES", "NQ", "ES"]);
  });

  it("refuses to cancel another owner's job unless forced; the owner and an unlabelled caller may", async () => {
    const db = memDb();
    const { request, calls } = deferredRequest();
    const m = manager(db, request);
    const a = m.startJob({ symbol: "NQ", rawTimeframe: "15m", days: [D1, D2], template: TEMPLATE, owner: "mcp:a" });
    if ("error" in a) throw new Error(a.error);
    await flush();

    expect(m.cancel(a.job.jobId, { by: "mcp:b" })).toMatchObject({ error: expect.stringMatching(/another conversation \(mcp:a\)/) });
    expect(m.status(a.job.jobId)).toMatchObject({ job: { state: "running" } });
    expect(m.cancel(a.job.jobId, { by: "mcp:b", force: true })).toMatchObject({ job: { state: "cancelled" } });

    const c = m.startJob({ symbol: "NQ", rawTimeframe: "15m", days: [D3], template: TEMPLATE, owner: "mcp:c" });
    if ("error" in c) throw new Error(c.error);
    expect(m.cancel(c.job.jobId, { by: "mcp:c" })).toMatchObject({ job: { state: "cancelled" } });

    calls[0].release(() => seed15m(db, D1));
    await m.whenSettled(a.job.jobId);
    await m.whenSettled(c.job.jobId);
  });

  it("names the other conversation when its job already owns the days", async () => {
    const db = memDb();
    const { request } = deferredRequest();
    const m = manager(db, request);
    m.startJob({ symbol: "NQ", rawTimeframe: "15m", days: [D1, D2], template: TEMPLATE, owner: "mcp:a" });
    const clash = m.startJob({ symbol: "NQ", rawTimeframe: "15m", days: [D2], template: TEMPLATE, owner: "mcp:b" });
    expect(clash).toMatchObject({ error: expect.stringMatching(/another conversation's job/) });
  });
});

describe("prefetch_status contract notes", () => {
  it("lists contract disputes recorded on the job's days, and nothing when there are none", async () => {
    const db = memDb();
    const m = manager(db, healingRequest(db));
    const started = m.startJob({ symbol: "NQ", rawTimeframe: "15m", days: [D1, D2], template: TEMPLATE });
    if ("error" in started) throw new Error(started.error);
    const id = started.job.jobId;
    for (let i = 0; i < 50 && m.status().jobs.find((j) => j.jobId === id)?.state === "running"; i++) {
      await flush();
    }
    expect(m.status().jobs.find((j) => j.jobId === id)?.contractNotes).toBeUndefined();

    const created = m.status().jobs.find((j) => j.jobId === id)?.createdAt ?? 0;
    recordContractEvent(db, {
      symbol: "NQ", sessionDay: D2.label, kind: "reassigned",
      from: "NQ 06-26", to: "NQ 09-26", ts: created + 5, count: 1,
      detail: "92 bar(s) kept, no longer served",
    });
    recordContractEvent(db, {
      symbol: "NQ", sessionDay: D1.label, kind: "off_front",
      from: "NQ 09-26", to: "NQ 06-26", ts: created - 100, count: 9,
    });
    recordContractEvent(db, {
      symbol: "NQ", sessionDay: D3.label, kind: "off_front",
      from: "NQ 09-26", to: "NQ 06-26", ts: created + 5, count: 3,
    });
    const snap = m.status().jobs.find((j) => j.jobId === id);
    expect(snap?.contractNotes).toEqual([
      expect.stringMatching(/^2026-05-05: front contract moved NQ 06-26 → NQ 09-26/),
    ]);
  });
});

describe("a day serving two contracts is fetched again", () => {
  function seedMixed15m(db: Database.Database, day: SessionDay): void {
    const stmt = db.prepare(
      `INSERT INTO candles (symbol, timeframe, timestamp, open, high, low, close, volume, contract)
       VALUES ('NQ', '15m', ?, 1, 2, 0.5, 1.5, 10, ?)`,
    );
    let i = 0;
    for (let t = day.startUnix + 900; t <= day.endUnix; t += 900) {
      stmt.run(t, i++ % 2 ? "NQ 06-26" : "NQ 09-26");
    }
  }

  async function settled(m: PrefetchManager, id: string) {
    const find = () => m.status().jobs.find((j) => j.jobId === id);
    for (let i = 0; i < 50 && find()?.state === "running"; i++) await flush();
    const snap = find();
    if (!snap) throw new Error("job vanished");
    return snap;
  }

  it("the job fetches it, and the fetch assigns one contract", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const db = memDb();
      seedMixed15m(db, D1);
      let calls = 0;
      const request: BridgeRequest = async (_type, payload) => {
        calls++;
        const candles = [];
        for (let t = (payload.from as number) + 900; t <= (payload.to as number); t += 900) {
          candles.push({ timestamp: t, open: 1, high: 2, low: 0.5, close: 1.5, volume: 10 });
        }
        ingestCandles("NQ", "15m", candles, db, {
          mode: "day-refill",
          nowUnix: D3.endUnix + 7200, // after the job was created
          contractForDay: () => "NQ 09-26",
        });
        return {};
      };
      const m = manager(db, request);
      const started = m.startJob({ symbol: "NQ", rawTimeframe: "15m", days: [D1], template: TEMPLATE });
      if ("error" in started) throw new Error(started.error);
      expect(started.job.alreadyComplete).toBe(0);

      const snap = await settled(m, started.job.jobId);
      expect(calls).toBe(1);
      expect(snap).toMatchObject({ state: "completed", fetched: 1, failed: 0 });
      expect(snap.contractNotes).toEqual([
        expect.stringMatching(/^2026-05-04: front contract moved NQ 06-26 → NQ 09-26/),
      ]);
    } finally {
      log.mockRestore();
    }
  });

  it("names the cause when the fetch brings no bars", async () => {
    const db = memDb();
    seedMixed15m(db, D1);
    const m = manager(db, async () => ({}));
    const started = m.startJob({ symbol: "NQ", rawTimeframe: "15m", days: [D1], template: TEMPLATE });
    if ("error" in started) throw new Error(started.error);

    const snap = await settled(m, started.job.jobId);
    expect(snap.state).toBe("completed_with_failures");
    expect(snap.failures[0].error).toMatch(/still serves bars from two contracts/);
  });
});
