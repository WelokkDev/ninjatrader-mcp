import { describe, it, expect } from "vitest";
import type { WebSocket } from "ws";
import {
  BARS_REBUILT_CAP,
  capsError,
  DRAW_V2_CAP,
  NT8_ZONE_CAP,
  PRE_CAPS_ADDON_CAPS,
  silentRebuildWarning,
  staleDrawError,
  staleZoneError,
} from "../caps.js";
import { BridgeRequestError, ConnectionManager } from "../connection.js";

describe("capsError", () => {
  it("passes an op the AddOn advertises", () => {
    expect(capsError("place_oco", ["place_order", "place_oco"])).toBeNull();
  });

  it("names the fix for an op it does not", () => {
    const msg = capsError("set_indicator_params", ["place_order"]);
    expect(msg).toContain("does not support set_indicator_params");
    expect(msg).toContain("recompile");
  });

  it("treats absent caps as the pre-caps AddOn, not as a wildcard", () => {
    expect(capsError("place_order", null)).toBeNull();
    expect(capsError("flatten", null)).not.toBeNull();
    expect(PRE_CAPS_ADDON_CAPS).toEqual(["place_order"]);
  });

  it("asks for a retry, not a recompile, before the hello arrives", () => {
    const msg = capsError("flatten", undefined);
    expect(msg).toContain("again in a moment");
    expect(msg).not.toContain("recompile");
  });
});

describe("staleDrawError", () => {
  it("passes an AddOn that advertises draw.v2", () => {
    expect(staleDrawError([DRAW_V2_CAP])).toBeNull();
  });

  it("names both folders to copy for one that does not, caps or no caps", () => {
    for (const caps of [["place_order"], null]) {
      const msg = staleDrawError(caps);
      expect(msg).toContain("mcp-bridge*.cs");
      expect(msg).toContain("mcp-renderer.cs");
    }
  });

  it("asks for a retry before the hello arrives", () => {
    expect(staleDrawError(undefined)).toContain("again in a moment");
  });
});

describe("ConnectionManager.getCaps", () => {
  it("is undefined between the socket attaching and the hello", () => {
    const listeners = new Map<string, (...args: never[]) => void>();
    const socket = {
      on(event: string, cb: (...args: never[]) => void) { listeners.set(event, cb); },
      send() {},
      close() {},
    } as unknown as WebSocket;
    const cm = new ConnectionManager();
    expect(cm.getCaps()).toBeNull();

    cm.attach(socket);
    expect(cm.isConnected()).toBe(true);
    expect(cm.getCaps()).toBeUndefined();

    listeners.get("message")!(
      JSON.stringify({ v: 1, type: "hello", ntVersion: "NT8", instruments: [], caps: ["connect_feed"] }) as never,
    );
    expect(cm.getCaps()).toEqual(["connect_feed"]);

    listeners.get("close")!(1000 as never, Buffer.from("") as never);
    expect(cm.getCaps()).toBeNull();
  });

  it("is null after a hello without caps, from an AddOn that predates them", () => {
    const listeners = new Map<string, (...args: never[]) => void>();
    const socket = {
      on(event: string, cb: (...args: never[]) => void) { listeners.set(event, cb); },
      send() {},
      close() {},
    } as unknown as WebSocket;
    const cm = new ConnectionManager();
    cm.attach(socket);
    listeners.get("message")!(JSON.stringify({ v: 1, type: "hello", ntVersion: "NT8", instruments: [] }) as never);
    expect(cm.getCaps()).toBeNull();
    listeners.get("close")!(1000 as never, Buffer.from("") as never);
  });
});

describe("silentRebuildWarning", () => {
  it("flags an AddOn that does not advertise bars_rebuilt, caps or no caps", () => {
    expect(silentRebuildWarning(["connect_feed", NT8_ZONE_CAP])).toMatch(/feed reconnect.*recompile/);
    expect(silentRebuildWarning(null)).not.toBeNull();
    expect(silentRebuildWarning(undefined)).not.toBeNull();
  });

  it("passes an AddOn that advertises it", () => {
    expect(silentRebuildWarning([BARS_REBUILT_CAP])).toBeNull();
  });
});

describe("staleZoneError", () => {
  it("flags an Eastern-assuming AddOn on an NT8 set to another zone", () => {
    const msg = staleZoneError(["connect_feed"], "Central Standard Time");
    expect(msg).toContain("Central Standard Time");
    expect(msg).toContain("recompile");
    expect(staleZoneError(null, "Pacific Standard Time")).not.toBeNull();
  });

  it("does not take Sydney or Cancun for New York", () => {
    expect(staleZoneError(null, "AUS Eastern Standard Time")).not.toBeNull();
    expect(staleZoneError(null, "Eastern Standard Time (Mexico)")).not.toBeNull();
  });

  it("passes an AddOn that converts through NT8's zone, whatever the zone", () => {
    expect(staleZoneError([NT8_ZONE_CAP], "Central Standard Time")).toBeNull();
    expect(staleZoneError([NT8_ZONE_CAP], "Tokyo Standard Time")).toBeNull();
  });

  it("passes an old AddOn when NT8 runs in Eastern or the zone is unknown", () => {
    expect(staleZoneError(null, "Eastern Standard Time")).toBeNull();
    expect(staleZoneError(null, "US Eastern Standard Time")).toBeNull();
    expect(staleZoneError(null, "unknown(local:Central Standard Time)")).toBeNull();
    expect(staleZoneError(null, undefined)).toBeNull();
  });
});

describe("ConnectionManager.request: bar times from an Eastern-assuming AddOn", () => {
  function connect(hello: Record<string, unknown>) {
    const listeners = new Map<string, (...args: never[]) => void>();
    const sent: string[] = [];
    const socket = {
      on(event: string, cb: (...args: never[]) => void) { listeners.set(event, cb); },
      send(data: string) { sent.push(data); },
      close() {},
    } as unknown as WebSocket;
    const cm = new ConnectionManager();
    cm.attach(socket);
    listeners.get("message")!(
      JSON.stringify({ v: 1, type: "hello", ntVersion: "NT8", instruments: [], ...hello }) as never,
    );
    const close = () => listeners.get("close")!(1000 as never, Buffer.from("") as never);
    return { cm, sent, close };
  }

  it("refuses bar requests before they reach the wire, and lets the rest through", () => {
    const { cm, sent, close } = connect({ caps: ["connect_feed"], timeZone: "Central Standard Time" });
    for (const type of ["request_candles", "subscribe_bars"]) {
      let err: unknown;
      try {
        void cm.request(type, {});
      } catch (e) {
        err = e;
      }
      expect(err).toBeInstanceOf(BridgeRequestError);
      expect((err as BridgeRequestError).kind).toBe("refused");
      expect((err as BridgeRequestError).wasSent).toBe(false);
      expect((err as Error).message).toContain(`${type} refused`);
    }
    expect(sent).toHaveLength(0);

    cm.request("get_positions", {}).catch(() => {});
    expect(sent).toHaveLength(1);
    close();
  });

  it("sends bar requests once the AddOn advertises the zone cap", () => {
    const { cm, sent, close } = connect({ caps: [NT8_ZONE_CAP], timeZone: "Central Standard Time" });
    cm.request("request_candles", {}).catch(() => {});
    expect(sent).toHaveLength(1);
    close();
  });
});
