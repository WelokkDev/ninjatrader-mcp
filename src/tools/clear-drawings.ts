import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  getAddonCaps as defaultGetAddonCaps,
  isConnected as defaultIsConnected,
  send as defaultSend,
  staleDrawError,
  type AddonCaps,
} from "../bridge/index.js";
import type { ClearDrawingsMessage, OutboundMessage } from "../bridge/protocol.js";
import { errorResult, jsonResult, type ToolResult } from "./result.js";
import { STDIO_SESSION, type SessionContext } from "./session.js";

export interface ClearDrawingsArgs {
  symbol?: string;
  ids?: string[];
  all?: boolean;
}

export interface ClearDrawingsDeps {
  isConnected: () => boolean;
  send: (message: OutboundMessage) => boolean;
  getAddonCaps: () => AddonCaps;
  drawn?: Map<string, Set<string>>;
}

export function createClearDrawingsHandler(deps: ClearDrawingsDeps) {
  return async ({ symbol, ids, all }: ClearDrawingsArgs): Promise<ToolResult> => {
    if (!deps.isConnected()) {
      return errorResult(
        "NinjaTrader is not connected — start NT8 with the McpBridge AddOn before calling clear_drawings.",
      );
    }
    const stale = staleDrawError(deps.getAddonCaps());
    if (stale !== null) return errorResult(`clear_drawings: ${stale}`);

    const drawn = deps.drawn ?? new Map<string, Set<string>>();
    const charts = [...drawn].filter(([s]) => symbol === undefined || s === symbol);
    let target: string[] | undefined = ids && ids.length > 0 ? ids : undefined;
    let scope: "ids" | "all" | "own" = target ? "ids" : "all";
    if (!target && !all) {
      target = [...new Set(charts.flatMap(([, own]) => [...own]))];
      scope = "own";
      if (target.length === 0) {
        return errorResult(
          "This conversation has drawn nothing" +
            (symbol ? ` on ${symbol}` : "") +
            ". Pass ids to clear specific drawings, or all:true to clear every drawing on the chart(s) — including other conversations'.",
          { cleared: [] },
        );
      }
    }

    const message: ClearDrawingsMessage = {
      v: 1,
      type: "clear_drawings",
      ...(symbol !== undefined ? { symbol } : {}),
      ...(target ? { ids: target } : {}),
    };
    const dispatched = deps.send(message);
    // Same semantics as the AddOn's StoreClear.
    if (dispatched) {
      for (const [s, own] of charts) {
        if (target) for (const id of target) own.delete(id);
        if (!target || own.size === 0) drawn.delete(s);
      }
    }

    return jsonResult({ dispatched, symbol, scope, ids: target ?? null });
  };
}

export function registerClearDrawings(server: McpServer, session: SessionContext = STDIO_SESSION): void {
  const handler = createClearDrawingsHandler({
    isConnected: defaultIsConnected,
    send: defaultSend,
    getAddonCaps: defaultGetAddonCaps,
    drawn: session.drawn,
  });

  server.tool(
    "clear_drawings",
    "Remove drawings previously created via draw (cleared by id; works for any shape). Omit symbol to act on every chart with the renderer attached. Scope: with ids, exactly those; with all:true, EVERY drawing, including ones other conversations created; with neither, only what THIS conversation drew (the safe default when several conversations share the charts).",
    {
      symbol: z
        .string()
        .min(1)
        .optional()
        .describe("Restrict clear to a single chart symbol; omit to apply to all"),
      ids: z
        .array(z.string().min(1))
        .optional()
        .describe("Specific drawing ids to clear"),
      all: z
        .boolean()
        .optional()
        .describe("Clear every drawing, not just this conversation's own"),
    },
    handler,
  );
}
