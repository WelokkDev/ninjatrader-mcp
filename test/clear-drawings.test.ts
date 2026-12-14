import { describe, it, expect } from "vitest";
import { createClearDrawingsHandler } from "../src/tools/clear-drawings.js";
import { DRAW_V2_CAP } from "../src/bridge/caps.js";
import type { OutboundMessage } from "../src/bridge/protocol.js";

function captureSend() {
  const sent: OutboundMessage[] = [];
  return {
    sent,
    send: (m: OutboundMessage) => {
      sent.push(m);
      return true;
    },
  };
}

describe("clear_drawings handler", () => {
  it("dispatches with symbol + ids", async () => {
    const cap = captureSend();
    const handler = createClearDrawingsHandler({
      isConnected: () => true,
      send: cap.send,
      getAddonCaps: () => [DRAW_V2_CAP],
    });

    await handler({ symbol: "NQ", ids: ["a", "b"] });

    expect(cap.sent[0]).toEqual({
      v: 1,
      type: "clear_drawings",
      symbol: "NQ",
      ids: ["a", "b"],
    });
  });

  it("all:true with an empty ids array sends the clear-everything form", async () => {
    const cap = captureSend();
    const handler = createClearDrawingsHandler({
      isConnected: () => true,
      send: cap.send,
      getAddonCaps: () => [DRAW_V2_CAP],
    });

    await handler({ symbol: "NQ", ids: [], all: true });

    expect(cap.sent[0]).toEqual({ v: 1, type: "clear_drawings", symbol: "NQ" });
    expect(cap.sent[0]).not.toHaveProperty("ids");
  });

  it("all:true without a symbol is the clear-all-charts form", async () => {
    const cap = captureSend();
    const handler = createClearDrawingsHandler({
      isConnected: () => true,
      send: cap.send,
      getAddonCaps: () => [DRAW_V2_CAP],
    });

    await handler({ all: true });

    expect(cap.sent[0]).toEqual({ v: 1, type: "clear_drawings" });
    expect(cap.sent[0]).not.toHaveProperty("symbol");
  });

  it("with neither ids nor all, a caller that drew nothing gets a refusal and nothing is sent", async () => {
    const cap = captureSend();
    const handler = createClearDrawingsHandler({
      isConnected: () => true,
      send: cap.send,
      getAddonCaps: () => [DRAW_V2_CAP],
    });

    const res = await handler({});

    expect(res.isError).toBe(true);
    expect(cap.sent).toHaveLength(0);
  });

  it("does not call send when bridge is disconnected", async () => {
    const cap = captureSend();
    const handler = createClearDrawingsHandler({
      isConnected: () => false,
      send: cap.send,
      getAddonCaps: () => [DRAW_V2_CAP],
    });

    const result = await handler({ symbol: "NQ" });
    expect(cap.sent).toHaveLength(0);
    expect(result.content[0].text).toMatch(/NinjaTrader is not connected/);
  });

  it("refuses, sending nothing, when the AddOn predates clear_drawings", async () => {
    const cap = captureSend();
    const handler = createClearDrawingsHandler({
      isConnected: () => true,
      send: cap.send,
      getAddonCaps: () => ["place_order"],
    });

    const result = await handler({ symbol: "NQ", all: true });
    expect(cap.sent).toHaveLength(0);
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(/mcp-renderer\.cs/);
  });
});
