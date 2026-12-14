import { describe, it, expect } from "vitest";
import { createDrawHandler } from "../draw.js";
import { DRAW_V2_CAP, type AddonCaps } from "../../bridge/caps.js";
import type { OutboundMessage } from "../../bridge/protocol.js";

function harness(connected = true, attached: string[] = ["NQ"], caps: AddonCaps = [DRAW_V2_CAP]) {
  const sent: OutboundMessage[] = [];
  const handler = createDrawHandler({
    isConnected: () => connected,
    send: (m) => {
      sent.push(m);
      return true;
    },
    getAddonCaps: () => caps,
    knownInstruments: () => attached,
  });
  return { handler, sent };
}

describe("draw tool", () => {
  it("sends a rectangle draw message with style", async () => {
    const { handler, sent } = harness();
    await handler({
      id: "z1",
      symbol: "NQ",
      shape: { kind: "rectangle", top: 25000, bottom: 24990, fromTs: 100, toTs: 200 },
      style: { color: "#22c55e", opacity: 0.25, label: "ENTRY" },
    });
    expect(sent).toEqual([
      {
        v: 1,
        type: "draw",
        id: "z1",
        symbol: "NQ",
        shape: { kind: "rectangle", top: 25000, bottom: 24990, fromTs: 100, toTs: 200 },
        style: { color: "#22c55e", opacity: 0.25, label: "ENTRY" },
      },
    ]);
  });

  it("takes a rectangle's edges in either order and sends the higher as top", async () => {
    const { handler, sent } = harness();
    const res = await handler({ id: "z2", symbol: "NQ", shape: { kind: "rectangle", top: 24990, bottom: 25000 } });
    expect(sent[0]).toMatchObject({ shape: { kind: "rectangle", top: 25000, bottom: 24990 } });
    expect(JSON.parse(res.content[0].text).shape).toMatchObject({ top: 25000, bottom: 24990 });
  });

  it("refuses a rectangle the connected AddOn would draw at price 0", async () => {
    const { handler, sent } = harness(true, ["NQ"], ["place_order"]);
    const res = await handler({ id: "z3", symbol: "NQ", shape: { kind: "rectangle", top: 25000, bottom: 24990 } });
    expect(sent).toHaveLength(0);
    expect(res.isError).toBe(true);
    expect(JSON.parse(res.content[0].text).error).toMatch(/mcp-renderer\.cs/);
  });

  it("still sends the shapes an older AddOn reads correctly", async () => {
    const { handler, sent } = harness(true, ["NQ"], ["place_order"]);
    await handler({ id: "h0", symbol: "NQ", shape: { kind: "hline", price: 2000 } });
    expect(sent).toHaveLength(1);
  });

  it("sends an hline with no style", async () => {
    const { handler, sent } = harness();
    await handler({ id: "h1", symbol: "NQ", shape: { kind: "hline", price: 2000 } });
    expect(sent[0]).toMatchObject({ type: "draw", id: "h1", shape: { kind: "hline", price: 2000 } });
    expect((sent[0] as any).style).toBeUndefined();
  });

  it("sends a text shape", async () => {
    const { handler, sent } = harness();
    await handler({ id: "t1", symbol: "NQ", shape: { kind: "text", ts: 100, price: 25000, text: "hi" } });
    expect(sent[0]).toMatchObject({ shape: { kind: "text", text: "hi", ts: 100, price: 25000 } });
  });

  it("sends a riskreward shape in the stop form", async () => {
    const { handler, sent } = harness();
    await handler({
      id: "rr1",
      symbol: "NQ",
      shape: { kind: "riskreward", entry: 25000, stop: 24980, ratio: 3, fromTs: 100, toTs: 200 },
      style: { color: "#3b82f6", label: "LONG 1:3" },
    });
    expect(sent[0]).toMatchObject({
      type: "draw",
      id: "rr1",
      shape: { kind: "riskreward", entry: 25000, stop: 24980, ratio: 3, fromTs: 100, toTs: 200 },
      style: { color: "#3b82f6", label: "LONG 1:3" },
    });
    expect((sent[0] as any).shape.target).toBeUndefined();
  });

  it("sends a riskreward shape in the target form", async () => {
    const { handler, sent } = harness();
    await handler({
      id: "rr2",
      symbol: "NQ",
      shape: { kind: "riskreward", entry: 25000, target: 25060, ratio: 3 },
    });
    expect(sent[0]).toMatchObject({ shape: { kind: "riskreward", entry: 25000, target: 25060, ratio: 3 } });
    expect((sent[0] as any).shape.stop).toBeUndefined();
  });

  it("does not send when NT is disconnected", async () => {
    const { handler, sent } = harness(false);
    const res = await handler({ id: "x", symbol: "NQ", shape: { kind: "vline", ts: 100 } });
    expect(sent).toHaveLength(0);
    expect(res.isError).toBe(true);
    expect(JSON.parse(res.content[0].text).error).toMatch(/not connected/i);
  });

  it("adds a warning when the target symbol has no attached chart", async () => {
    const { handler } = harness(true, ["ES"]);
    const res = await handler({ id: "h", symbol: "NQ", shape: { kind: "hline", price: 2000 } });
    const payload = JSON.parse(res.content[0].text);
    expect(payload.dispatched).toBe(true);
    expect(payload.warning).toMatch(/NQ/);
  });

  it("adds no warning when the target symbol has an attached chart", async () => {
    const { handler } = harness(true, ["NQ"]);
    const res = await handler({ id: "h", symbol: "NQ", shape: { kind: "hline", price: 2000 } });
    const payload = JSON.parse(res.content[0].text);
    expect(payload.warning).toBeUndefined();
  });
});
