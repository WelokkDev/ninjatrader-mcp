import type { Database } from "better-sqlite3";
import type { SessionDay, SessionTemplate } from "../sessions/types.js";
import type { Timeframe } from "../types.js";
import { loadCalendar } from "../sessions/calendar.js";
import { sessionDayRange } from "../sessions/session-day.js";
import { tradingHoursFields } from "../sessions/nt8-hours.js";
import {
  assessSessionDay,
  classifySessionDay,
  candleFetchTimeoutMs,
  DAILY_FETCH_BATCH_DAYS,
  fetchUnrecordedDailyBars,
  withCandleTimeoutHint,
  type DayClassification,
  type SessionDayClass,
} from "./fill.js";
import { expectedBarCount, NOT_ANSWERED_NOTE, validateSessionDay } from "./validator.js";
import {
  contractEventsFor,
  describeContractEvent,
  servesMixedContracts,
} from "./contracts.js";
import { CLOSE_SETTLE_SECS } from "./day-records.js";
import { isSimulatedFeed } from "../../bridge/data-source.js";

// PrefetchManager — the single owner of NT8 history traffic.
//
// Two lanes over one executor: foreground get_candles fills (high
// priority) and background requests (low priority: job days and tick fetches),
// exactly one bridge request in flight — NT8 and the data provider handle
// concurrent history requests poorly. A resolved request is not success: every day is
// re-classified against the cache after its response, and failures stay
// on the job for prefetch_status. Jobs are in-memory; the cache is the
// durable state — re-issuing a prefetch after a restart fetches only the
// still-missing days. Queue wait does not count against the bridge
// timeout; the timer starts when the request fires.

export type BridgeRequest = (
  type: string,
  payload: Record<string, unknown>,
  timeoutMs?: number,
) => Promise<unknown>;

export interface PrefetchDeps {
  db: Database;
  isConnected: () => boolean;
  request: BridgeRequest;
  /** Clock (ms). Injectable so tests pin durations/ETAs deterministically. */
  nowMs?: () => number;
}

type DayState =
  | "pending"
  | "fetching"
  | "fetched"
  | "failed"
  | "cancelled"
  // Complete by execute time (hi-lane fill, late response) — no bridge
  // request issued; reported under alreadyComplete.
  | "skipped";

interface JobDay {
  day: SessionDay;
  state: DayState;
  error?: string;
  inProgress?: boolean; // fetched while the session was still open
}

export type PrefetchJobState =
  | "running"
  | "completed"
  | "completed_with_failures"
  | "cancelled";

interface Job {
  id: string;
  owner: string | null;
  symbol: string;
  rawTimeframe: Timeframe;
  template: SessionTemplate;
  createdAtMs: number;
  finishedAtMs: number | null;
  state: PrefetchJobState;
  days: JobDay[];
  alreadyComplete: string[];
  durationsMs: number[];
  expectedBarsToFetch: number;
  refetch: boolean;
  /** End of the last batched 1d request; a refetch job's days up to it were answered. */
  dailyFetchedThrough: number;
}

export interface PrefetchJobSnapshot {
  jobId: string;
  owner: string | null;
  symbol: string;
  timeframe: Timeframe;
  state: PrefetchJobState;
  daysTotal: number;
  alreadyComplete: number;
  fetched: number;
  failed: number;
  pending: number;
  cancelled: number;
  currentDay: string | null;
  inProgressDays: string[];
  expectedBarsToFetch: number;
  etaSecs: number | null;
  /** Per-day failure detail, capped at 10 entries; `failed` is the full count. */
  failures: Array<{ day: string; error: string }>;
  contractNotes?: string[];
  createdAt: number;
  finishedAt: number | null;
}

export interface StartJobArgs {
  symbol: string;
  rawTimeframe: Timeframe;
  days: SessionDay[];
  template: SessionTemplate;
  owner?: string;
  /** Fetch every closed day again, complete or flagged; imported days excepted. */
  refetch?: boolean;
}

export interface CancelOptions {
  by?: string;
  force?: boolean;
}

function flaggedError(c: DayClassification): string {
  return (
    `NinjaTrader already answered for this day after its close and it does not verify — ` +
    `${c.validation?.note ?? "unknown reason"}. Not fetched again automatically; ` +
    `prefetch_candles with refetch: true asks again.`
  );
}

const MAX_RETAINED_TERMINAL_JOBS = 20;
const MAX_REPORTED_FAILURES = 10;

type QueueTask = () => Promise<void>;

export class PrefetchManager {
  private readonly deps: PrefetchDeps;
  private readonly nowMs: () => number;
  private readonly hi: QueueTask[] = [];
  // Per owner, served round-robin so one long backfill can't starve another owner's short job.
  private readonly lo = new Map<string | null, QueueTask[]>();
  private inFlight = false;
  private readonly jobs = new Map<string, Job>();
  private readonly settlers = new Map<string, Array<() => void>>();
  private seq = 0;

  constructor(deps: PrefetchDeps) {
    this.deps = deps;
    this.nowMs = deps.nowMs ?? (() => Date.now());
  }

  /** Foreground lane: interactive fills run ahead of queued batch days. */
  scheduledRequest(
    type: string,
    payload: Record<string, unknown>,
    timeoutMs?: number,
  ): Promise<unknown> {
    return new Promise((resolve, reject) => {
      this.hi.push(async () => {
        try {
          resolve(await this.deps.request(type, payload, timeoutMs));
        } catch (err) {
          reject(err instanceof Error ? err : new Error(String(err)));
        }
      });
      void this.pump();
    });
  }

  /** `lane` takes a round-robin turn beside each job owner. */
  backgroundRequest(
    lane: string,
    type: string,
    payload: Record<string, unknown>,
    timeoutMs?: number,
  ): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const queue = this.lo.get(lane) ?? [];
      queue.push(async () => {
        try {
          resolve(await this.deps.request(type, payload, timeoutMs));
        } catch (err) {
          reject(err instanceof Error ? err : new Error(String(err)));
        }
      });
      this.lo.set(lane, queue);
      void this.pump();
    });
  }

  startJob(args: StartJobArgs): { error: string } | { job: PrefetchJobSnapshot } {
    if (!this.deps.isConnected()) {
      return {
        error:
          "NinjaTrader is not connected — start NT8 with the McpBridge addon, then retry. (Refusing to enqueue a job that would fail on every day.)",
      };
    }

    const nowSec = Math.floor(this.nowMs() / 1000);
    const refetch = args.refetch === true;
    const alreadyComplete: string[] = [];
    const flagged: JobDay[] = [];
    const toFetch: SessionDay[] = [];
    for (const day of args.days) {
      const c = assessSessionDay(this.deps.db, args.symbol, day, args.rawTimeframe, nowSec);
      // An imported day comes back without a validation and is never refetched.
      if (c.class === "complete" && (!refetch || c.validation === undefined)) {
        alreadyComplete.push(day.label);
      } else if (c.class === "flagged" && !refetch) {
        flagged.push({ day, state: "failed", error: flaggedError(c) });
      } else {
        toFetch.push(day);
      }
    }

    // One owner per (symbol, timeframe, day) — overlapping jobs would
    // double-fetch.
    for (const other of this.jobs.values()) {
      if (other.state !== "running") continue;
      if (other.symbol !== args.symbol || other.rawTimeframe !== args.rawTimeframe) continue;
      const owned = new Set(
        other.days
          .filter((d) => d.state === "pending" || d.state === "fetching")
          .map((d) => d.day.label),
      );
      const clash = toFetch.filter((d) => owned.has(d.label)).map((d) => d.label);
      if (clash.length > 0) {
        const head = clash.slice(0, 3).join(", ");
        const more = clash.length > 3 ? ` …and ${clash.length - 3} more` : "";
        const whose = other.owner !== null && other.owner !== args.owner ? " (another conversation's job)" : "";
        return {
          error: `Job ${other.id}${whose} is already fetching ${clash.length} of these day(s): ${head}${more}. Poll prefetch_status for it or cancel it first.`,
        };
      }
    }

    const id = `pf-${(++this.seq).toString(36)}`;
    const job: Job = {
      id,
      owner: args.owner ?? null,
      symbol: args.symbol,
      rawTimeframe: args.rawTimeframe,
      template: args.template,
      createdAtMs: this.nowMs(),
      finishedAtMs: null,
      state:
        toFetch.length > 0 ? "running" : flagged.length > 0 ? "completed_with_failures" : "completed",
      days: [...flagged, ...toFetch.map((day) => ({ day, state: "pending" as DayState }))].sort(
        (a, b) => a.day.startUnix - b.day.startUnix,
      ),
      alreadyComplete,
      durationsMs: [],
      expectedBarsToFetch: toFetch.reduce(
        (acc, d) => acc + expectedBarCount(d, args.rawTimeframe),
        0,
      ),
      refetch,
      dailyFetchedThrough: 0,
    };
    this.jobs.set(id, job);
    this.pruneTerminal();

    if (toFetch.length === 0) {
      job.finishedAtMs = this.nowMs();
      this.settle(id);
    } else {
      const queue = this.lo.get(job.owner) ?? [];
      for (const d of job.days) {
        if (d.state === "pending") queue.push(() => this.executeDay(job, d));
      }
      this.lo.set(job.owner, queue);
      void this.pump();
    }

    return { job: this.snapshot(job) };
  }

  status(): { jobs: PrefetchJobSnapshot[] };
  status(jobId: string): { error: string } | { job: PrefetchJobSnapshot };
  status(
    jobId?: string,
  ): { jobs: PrefetchJobSnapshot[] } | { error: string } | { job: PrefetchJobSnapshot } {
    if (jobId === undefined) {
      const jobs = [...this.jobs.values()]
        .sort((a, b) => b.createdAtMs - a.createdAtMs)
        .map((j) => this.snapshot(j));
      return { jobs };
    }
    const job = this.jobs.get(jobId);
    if (!job) {
      return { error: `unknown prefetch job "${jobId}" — jobs do not survive a server restart (the cache does; re-issue prefetch_candles to resume)` };
    }
    return { job: this.snapshot(job) };
  }

  cancel(jobId: string, opts: CancelOptions = {}): { error: string } | { job: PrefetchJobSnapshot } {
    const job = this.jobs.get(jobId);
    if (!job) return { error: `unknown prefetch job "${jobId}"` };
    if (job.owner !== null && opts.by !== undefined && job.owner !== opts.by && !opts.force) {
      return {
        error: `prefetch job "${jobId}" was started by another conversation (${job.owner}); pass force:true to cancel it anyway`,
      };
    }
    if (job.state === "running") {
      job.state = "cancelled";
      // Pending day-tasks self-skip; the in-flight request finishes and
      // its data still heals the cache.
    }
    return { job: this.snapshot(job) };
  }

  /** A cancelled job counts until its queued days drain. */
  hasRunningJob(): boolean {
    return [...this.jobs.values()].some((j) => !this.isSettled(j));
  }

  /** Resolves once the job is terminal AND its queued tasks have drained. */
  whenSettled(jobId: string): Promise<void> {
    const job = this.jobs.get(jobId);
    if (!job) return Promise.reject(new Error(`unknown prefetch job "${jobId}"`));
    if (this.isSettled(job)) return Promise.resolve();
    return new Promise((resolve) => {
      const list = this.settlers.get(jobId) ?? [];
      list.push(resolve);
      this.settlers.set(jobId, list);
    });
  }

  // ── internals ────────────────────────────────────────────────────────────

  private async pump(): Promise<void> {
    if (this.inFlight) return;
    const lane = this.hi.length > 0 ? undefined : this.lo.entries().next().value;
    const task = lane ? lane[1].shift() : this.hi.shift();
    if (!task) return;
    this.inFlight = true;
    try {
      await task();
    } catch (err) {
      // Task bodies handle their own errors; a bookkeeping bug must never
      // kill the executor loop.
      console.error("[prefetch] task error:", err);
    } finally {
      if (lane) {
        // Rotate only after the request, so owners who queued during it go first.
        const [owner, queue] = lane;
        this.lo.delete(owner);
        if (queue.length > 0) this.lo.set(owner, queue);
      }
      this.inFlight = false;
      void this.pump();
    }
  }

  private async executeDay(job: Job, d: JobDay): Promise<void> {
    if (job.state === "cancelled") {
      d.state = "cancelled";
      this.finalizeIfDone(job);
      return;
    }

    // A day can complete while queued (hi-lane inline fill, another
    // response): refetching is churn, and a degraded response could downgrade
    // it under day-refill ingest. Classify against current calendar geometry
    // rather than the window frozen at startJob — an early close recorded
    // since would make a complete cache read as partial, then fail.
    const freshDay = (): SessionDay => {
      try {
        const cal = loadCalendar(this.deps.db, job.template.name);
        return { label: d.day.label, ...sessionDayRange(d.day.label, job.template, cal) };
      } catch {
        // Day declared closed or unresolvable while queued — keep the
        // job-creation geometry and let the fetch path stay loud.
        return d.day;
      }
    };

    {
      const nowSec = Math.floor(this.nowMs() / 1000);
      if (job.rawTimeframe !== "1d") {
        await fetchUnrecordedDailyBars(
          this.deps.db, job.symbol, [freshDay()], job.rawTimeframe, job.template,
          this.deps.request, nowSec, this.dailyBatchEnd(job, d, nowSec),
        );
      }
      if (this.isCancelled(job)) {
        d.state = "cancelled";
        this.finalizeIfDone(job);
        return;
      }
      if (!job.refetch) {
        const c = assessSessionDay(this.deps.db, job.symbol, freshDay(), job.rawTimeframe, nowSec);
        if (c.class === "complete" || c.class === "flagged") {
          d.state = c.class === "complete" ? "skipped" : "failed";
          if (c.class === "flagged") d.error = flaggedError(c);
          this.finalizeIfDone(job);
          return;
        }
      }
    }

    d.state = "fetching";
    const t0 = this.nowMs();
    try {
      // A session-day holds ONE daily bar, so fetching day-by-day would be one
      // round-trip per bar. Widen the request to cover the next batch of this
      // job's still-pending days; when their turn comes they classify complete
      // and self-skip (a refetch job skips them by date), so a 200-day daily
      // job costs ~2 requests, not 200.
      // The feed NT8 named for its answer; undefined when this day rode an earlier 1d batch.
      let feed: string | undefined;
      if (job.rawTimeframe !== "1d" || d.day.endUnix > job.dailyFetchedThrough) {
        const to = job.rawTimeframe === "1d" ? this.dailyBatchEnd(job, d) : d.day.endUnix;
        const resp = await this.deps.request(
          "request_candles",
          {
            symbol: job.symbol,
            timeframe: job.rawTimeframe,
            from: d.day.startUnix,
            to,
            ...tradingHoursFields(job.template),
          },
          candleFetchTimeoutMs(job.rawTimeframe),
        );
        const named = (resp as { dataSource?: unknown } | undefined)?.dataSource;
        feed = typeof named === "string" ? named.trim() : "";
        if (job.rawTimeframe === "1d" && job.refetch && !isSimulatedFeed(feed)) {
          job.dailyFetchedThrough = to;
        }
      }

      // Verify what actually landed — ingest runs in the candles_response
      // handler before this continuation resumes. Against current geometry,
      // since ingest stored the bars under the current calendar.
      const nowSec = Math.floor(this.nowMs() / 1000);
      const cls = classifySessionDay(this.deps.db, job.symbol, freshDay(), job.rawTimeframe, nowSec);
      if (isSimulatedFeed(feed)) {
        // Ingest rejected the bars, so whatever the cache held before is all it holds now.
        d.state = "failed";
        d.error =
          "NinjaTrader answered from its Simulated Data Feed — those bars are synthetic and were rejected, so nothing was fetched; connect a real data feed and run the job again";
      } else if (cls === "complete") {
        d.state = "fetched";
      } else if (cls === "in_progress") {
        d.state = "fetched";
        d.inProgress = true;
      } else {
        d.state = "failed";
        d.error = this.unverifiedReason(job, freshDay(), cls, feed, nowSec);
      }
      job.durationsMs.push(this.nowMs() - t0);
    } catch (err) {
      d.state = "failed";
      d.error = withCandleTimeoutHint(err instanceof Error ? err.message : String(err));
    }
    this.finalizeIfDone(job);
  }

  /** Why a day still does not pass after NT8's response for it arrived. */
  private unverifiedReason(
    job: Job,
    day: SessionDay,
    cls: SessionDayClass,
    feed: string | undefined,
    nowSec: number,
  ): string {
    const { db } = this.deps;
    const { note, facts } = validateSessionDay(db, job.symbol, day, job.rawTimeframe, nowSec);
    const entry = loadCalendar(db, job.template.name).get(day.label);
    if (
      entry?.kind === "modified" && !entry.closeTime && !entry.openTime &&
      (facts?.offGrid.length ?? 0) > 0
    ) {
      return "response received but the day is a declared half-day with no close time, so its bars off the template grid can't be judged — NinjaTrader's calendar sync gave none; recompile the McpBridge AddOn on this machine and reconnect, or enter the close time manually";
    }
    if (servesMixedContracts(db, job.symbol, job.rawTimeframe, day)) {
      return "response received but the day still serves bars from two contracts — NinjaTrader sent no bars to assign its front contract; prefetch a timeframe not yet cached for that day to assign it";
    }
    if (note === NOT_ANSWERED_NOTE) {
      if (feed === "") {
        return "response received, but NinjaTrader named no connected data provider: it answered from its local files, which does not count as fetching the day — connect the data feed and run the job again";
      }
      if (nowSec < day.endUnix + CLOSE_SETTLE_SECS) {
        return "response received, but less than five minutes after the day's close, too soon to count as its final answer — run the job again";
      }
      return "response received but it could not be recorded as NinjaTrader's answer for the day — run the job again";
    }
    return `response received but the day does not verify — ${note ?? `it is still ${cls} in the cache`}`;
  }

  // A method, so a check made after an await is not narrowed away.
  private isCancelled(job: Job): boolean {
    return job.state === "cancelled";
  }

  /** End of the batched daily request that starts at `d`: the end of the last
   *  of the next DAILY_FETCH_BATCH_DAYS still-pending days in this job. Never
   *  reaches outside the job's own days, nor past `closedBy` when given. */
  private dailyBatchEnd(job: Job, d: JobDay, closedBy = Infinity): number {
    const from = job.days.indexOf(d);
    if (from < 0) return d.day.endUnix;
    let end = d.day.endUnix;
    let taken = 1;
    for (let i = from + 1; i < job.days.length && taken < DAILY_FETCH_BATCH_DAYS; i++) {
      if (job.days[i].state !== "pending" || job.days[i].day.endUnix > closedBy) continue;
      end = job.days[i].day.endUnix;
      taken++;
    }
    return end;
  }

  private finalizeIfDone(job: Job): void {
    const open = job.days.some((d) => d.state === "pending" || d.state === "fetching");
    if (open) return;
    if (job.state !== "cancelled") {
      job.state = job.days.some((d) => d.state === "failed")
        ? "completed_with_failures"
        : "completed";
    }
    job.finishedAtMs = this.nowMs();
    const s = this.snapshot(job);
    console.error(
      `[prefetch] ${job.id} ${job.state}: ${s.fetched} fetched, ${s.failed} failed, ${s.cancelled} cancelled (${job.symbol} ${job.rawTimeframe})`,
    );
    this.settle(job.id);
    this.pruneTerminal();
  }

  private isSettled(job: Job): boolean {
    return (
      job.state !== "running" &&
      !job.days.some((d) => d.state === "pending" || d.state === "fetching")
    );
  }

  private settle(jobId: string): void {
    const list = this.settlers.get(jobId);
    if (!list) return;
    this.settlers.delete(jobId);
    for (const resolve of list) resolve();
  }

  private pruneTerminal(): void {
    // Only settled jobs are prunable — a cancelled job can still have
    // day-tasks draining, and evicting it would orphan whenSettled promises.
    const terminal = [...this.jobs.values()]
      .filter((j) => j.state !== "running" && this.isSettled(j))
      .sort((a, b) => b.createdAtMs - a.createdAtMs);
    for (const j of terminal.slice(MAX_RETAINED_TERMINAL_JOBS)) {
      this.jobs.delete(j.id);
      this.settlers.delete(j.id);
    }
  }

  private snapshot(job: Job): PrefetchJobSnapshot {
    let fetched = 0;
    let skipped = 0;
    let failed = 0;
    let pending = 0;
    let cancelled = 0;
    let currentDay: string | null = null;
    const inProgressDays: string[] = [];
    const failures: Array<{ day: string; error: string }> = [];
    for (const d of job.days) {
      switch (d.state) {
        case "fetched":
          fetched++;
          if (d.inProgress) inProgressDays.push(d.day.label);
          break;
        case "skipped":
          skipped++;
          break;
        case "failed":
          failed++;
          if (failures.length < MAX_REPORTED_FAILURES) {
            failures.push({ day: d.day.label, error: d.error ?? "unknown error" });
          }
          break;
        case "fetching":
          currentDay = d.day.label;
          pending++;
          break;
        case "pending":
          pending++;
          break;
        case "cancelled":
          cancelled++;
          break;
      }
    }
    const etaSecs =
      job.durationsMs.length > 0 && pending > 0
        ? Math.max(
            1,
            Math.round(
              (job.durationsMs.reduce((a, b) => a + b, 0) / job.durationsMs.length / 1000) *
                pending,
            ),
          )
        : null;
    const labels = [...job.days.map((d) => d.day.label), ...job.alreadyComplete].sort();
    // Only events since the job started; older ones are not its doing.
    const createdAtSec = Math.floor(job.createdAtMs / 1000);
    const contractNotes =
      labels.length > 0
        ? contractEventsFor(this.deps.db, job.symbol, labels[0], labels[labels.length - 1])
            .filter((e) => e.lastTs >= createdAtSec)
            .map(describeContractEvent)
        : [];
    return {
      jobId: job.id,
      owner: job.owner,
      symbol: job.symbol,
      timeframe: job.rawTimeframe,
      state: job.state,
      daysTotal: job.days.length + job.alreadyComplete.length,
      // Plan-time completes plus execute-time skips, so `fetched` stays
      // reconcilable against actual bridge round-trips.
      alreadyComplete: job.alreadyComplete.length + skipped,
      fetched,
      failed,
      pending,
      cancelled,
      currentDay,
      inProgressDays,
      expectedBarsToFetch: job.expectedBarsToFetch,
      etaSecs,
      failures,
      ...(contractNotes.length > 0 ? { contractNotes } : {}),
      createdAt: Math.floor(job.createdAtMs / 1000),
      finishedAt: job.finishedAtMs === null ? null : Math.floor(job.finishedAtMs / 1000),
    };
  }
}
