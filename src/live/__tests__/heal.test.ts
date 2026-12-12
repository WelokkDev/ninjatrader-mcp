import { describe, it, expect, vi } from "vitest";
import {
  GapHealer,
  HEAL_MAX_WINDOW_SECS,
  type CatchUpRequest,
  type HealDeps,
} from "../heal.js";

const NOW = 1_789_000_000;

function req(over: Partial<CatchUpRequest> = {}): CatchUpRequest {
  return { symbol: "NQ", timeframe: "5m", cause: "seq_jump", sinceTs: NOW - 3_600, ...over };
}

function makeDeps(over: Partial<HealDeps> = {}): HealDeps {
  return {
    request: vi.fn(async () => ({})),
    isConnected: () => true,
    nowUnix: () => NOW,
    ...over,
  };
}

function deferred(): { promise: Promise<unknown>; resolve: (v: unknown) => void } {
  let resolve!: (v: unknown) => void;
  const promise = new Promise<unknown>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

describe("GapHealer", () => {
  it("declines while disconnected", async () => {
    const deps = makeDeps({ isConnected: () => false });
    const res = await new GapHealer(deps).heal(req());
    expect(res.requested).toBe(false);
    expect(res.reason).toMatch(/not connected/i);
    expect(deps.request).not.toHaveBeenCalled();
  });

  it("asks for the bars from the last one received through now, with the session template", async () => {
    const deps = makeDeps();
    const res = await new GapHealer(deps).heal(req());
    expect(res.requested).toBe(true);
    expect(deps.request).toHaveBeenCalledWith(
      "request_candles",
      {
        symbol: "NQ",
        timeframe: "5m",
        from: NOW - 3_600,
        to: NOW,
        tradingHoursTemplate: "cme_us_index_futures_eth",
        nt8TradingHours: "CME US Index Futures ETH",
      },
      expect.any(Number),
    );
  });

  it("reaches back no further than the timeframe's window", async () => {
    const deps = makeDeps();
    await new GapHealer(deps).heal(req({ timeframe: "1s", sinceTs: NOW - 86_400 }));
    const payload = (deps.request as ReturnType<typeof vi.fn>).mock.calls[0][1];
    expect(payload).toMatchObject({ from: NOW - HEAL_MAX_WINDOW_SECS["1s"], to: NOW });
  });

  it("folds losses during an ask into one follow-up from the earliest anchor", async () => {
    const first = deferred();
    const request = vi
      .fn()
      .mockImplementationOnce(() => first.promise)
      .mockImplementation(async () => ({}));
    const healer = new GapHealer(makeDeps({ request }));
    const p1 = healer.heal(req({ sinceTs: NOW - 600 }));
    const p2 = healer.heal(req({ sinceTs: NOW - 300 }));
    const p3 = healer.heal(req({ sinceTs: NOW - 900 }));
    expect(request).toHaveBeenCalledTimes(1);
    expect(healer.healsInFlight()).toBe(1);
    expect(healer.busy("NQ", "5m")).toBe(true);

    first.resolve({});
    await p1;
    await Promise.all([p2, p3]);
    expect(request).toHaveBeenCalledTimes(2);
    expect(request.mock.calls[1][1]).toMatchObject({ from: NOW - 900, to: NOW });
    expect(healer.busy("NQ", "5m")).toBe(false);
    expect(healer.healsInFlight()).toBe(0);
  });

  it("keeps each stream's ask separate", async () => {
    const first = deferred();
    const request = vi
      .fn()
      .mockImplementationOnce(() => first.promise)
      .mockImplementation(async () => ({}));
    const healer = new GapHealer(makeDeps({ request }));
    const p1 = healer.heal(req());
    await healer.heal(req({ timeframe: "1s", sinceTs: NOW - 60 }));
    expect(request).toHaveBeenCalledTimes(2);
    first.resolve({});
    await p1;
  });

  it("says so when NT8 answered without a data provider", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const request = vi.fn(async () => ({
      v: 1, id: "x", type: "candles_response", symbol: "NQ", timeframe: "5m",
      candles: [], dataSource: "",
    }));
    await new GapHealer(makeDeps({ request })).heal(req());
    expect(errors.mock.calls.flat().join("\n")).toMatch(/no data provider connected/);
    errors.mockRestore();
  });

  it("frees the stream when the ask rejects and reports why", async () => {
    const request = vi.fn(async () => {
      throw new Error("boom");
    });
    const healer = new GapHealer(makeDeps({ request }));
    const res = await healer.heal(req());
    expect(res.requested).toBe(false);
    expect(res.reason).toMatch(/boom/);
    expect(healer.busy("NQ", "5m")).toBe(false);
  });

  it("contains a synchronously-throwing request (real disconnected shape)", async () => {
    const request = vi.fn(() => {
      throw new Error("bridge not connected");
    }) as unknown as HealDeps["request"];
    const healer = new GapHealer(makeDeps({ request }));
    const res = await healer.heal(req());
    expect(res.requested).toBe(false);
    expect(healer.healsInFlight()).toBe(0);
  });
});
