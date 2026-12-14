# ninjatrader-mcp

Connect Claude to NinjaTrader 8. This is a local [MCP](https://modelcontextprotocol.io) server that lets Claude read futures candles, watch live bars and positions, draw on your charts, review your executed trades, and place orders behind three safety gates.

Everything runs on your own machine: a Node.js server on one side, a small NinjaTrader AddOn on the other, joined by a WebSocket that only listens on loopback.

Most often, I ask Claude to pull market data directly from NinjaTrader for a given symbol, timeframe, and date range. My private tools read the same data from the local cache, so I don't need to export files or connect to a separate market data API.

<!-- Demo video goes here. -->

## What you can ask for

| You say | What happens |
|---|---|
| "Show me NQ 5-minute bars for last Tuesday." | Candles for any session-day range, served from a local cache that fills itself from NinjaTrader. |
| "What's open right now?" | Live bars stream into the cache as they close. Open positions come with entry, working stops and targets, dollar risk and unrealized P&L. |
| "Mark yesterday's high and low on my chart." | Lines, boxes, labels and risk/reward tools are drawn on the live chart, and cleared on request. |
| "Go to June 12th at 9:30." | The chart scrolls and zooms. Indicator values and your own hand-drawn tools can be read back. |
| "How did I trade this week?" | Your real fills are imported from NinjaTrader's own database and paired into round trips. |
| "Buy 1 MNQ at market." | Off by default. The order tools aren't registered until you enable trading and allow-list an account. |

## How it works

```
┌────────┐  MCP   ┌─────────────────────┐   WebSocket   ┌───────────────────────┐
│ Claude │ ◀────▶ │ ninjatrader-mcp     │ ◀───────────▶ │ NinjaTrader 8         │
└────────┘ stdio  │ TypeScript, Node.js │ loopback only │ C# AddOn and renderer │
                  │ SQLite cache        │ token needed  │                       │
                  └─────────────────────┘               └───────────────────────┘
```

- **The server** is TypeScript. Candles, imported trades and a record of every order attempt live in one SQLite file.
- **The NinjaTrader side** is a C# AddOn that dials out to the server, plus an indicator that renders drawings on your charts.
- **One background process, the hub,** holds the NinjaTrader connection, so several Claude conversations can share it.

[TOOLS.md](TOOLS.md#how-data-moves) has the full diagram and the path each kind of request takes.

## Tools

The server registers 28 tools by default. Six order tools are added only once you allow-list an account and enable trading.

| Group | Tools |
|---|---|
| Market data | `get_candles`, `resolve_session_days`, `prefetch_candles`, `prefetch_status`, `prefetch_cancel` |
| Live | `subscribe_live_bars`, `unsubscribe_live_bars`, `live_feed_status`, `get_positions`, `subscribe_live_positions`, `unsubscribe_live_positions`, `connect_feed`, `list_sessions` |
| Charts | `draw`, `clear_drawings`, `get_drawings`, `list_open_charts`, `navigate_chart`, `list_chart_indicators`, `read_indicator_values`, `set_indicator_params` |
| Trades | `get_trades`, `sync_trades` |
| Tick history | `prefetch_ticks`, `prefetch_ticks_status`, `prefetch_ticks_cancel`, `tick_lake_status`, `tick_lake_show` |
| Orders (off by default) | `place_order`, `place_oco`, `change_order`, `cancel_order`, `cancel_all`, `flatten` |

[TOOLS.md](TOOLS.md) describes each one.

## Design notes

- **It refuses instead of guessing.** A closed day of candles counts as complete only after NinjaTrader has answered for it after the close. Each day is then checked against NinjaTrader's own daily bar (volume within 0.5%, high and low reached), and a day that fails is flagged in the result. A read that would exceed its row limit is refused, not truncated. Positions read while NinjaTrader is disconnected are marked stale, never assumed flat.
- **One order path, three gates.** Every order goes through a single service. The order tools are only registered when trading is enabled at startup, the server re-checks its config on every call, and the C# AddOn checks its own separate config before each order reaches NinjaTrader. Each gate fails closed, cancel and flatten stay available on an allow-listed account when trading is switched off, and every attempt is written to an audit table.
- **NinjaTrader is the source of truth.** Tick size, point value, trading hours, holidays, time zone and contract rollovers are read from NinjaTrader instead of being hard-coded, so a futures contract the server has never seen works on first use.
- **Two languages, one contract.** The wire protocol is declared once as Zod schemas. [Tests](test/contracts/) parse the C# source and fail when the AddOn and the server disagree on a message type, a field name or a capability flag.
- **Tested without the platform.** More than 1,400 tests run on a fresh clone with no NinjaTrader attached: session and daylight-saving math, cache fill and validation, the wire protocol, trade pairing and the order gates.

## Start reading here

- [`src/bridge/protocol.ts`](src/bridge/protocol.ts): every message that passes between the server and NinjaTrader.
- [`src/core/cache/day-records.ts`](src/core/cache/day-records.ts): the record of what NinjaTrader answered for each day, which decides whether cached candles can be trusted.
- [`src/execution/service.ts`](src/execution/service.ts): the one order path. Its C# counterpart is [`ninja-addon/addons/mcp-bridge-trading.cs`](ninja-addon/addons/mcp-bridge-trading.cs).

## Quick start

You need Windows with NinjaTrader 8, Node.js 20 or 22 and newer, and an MCP client such as Claude Code. The server itself is cross-platform, so NinjaTrader can also sit in a Windows VM.

```bash
git clone https://github.com/WelokkDev/ninjatrader-mcp
cd ninjatrader-mcp
npm install
npm run build
```

1. Run `npm start` once. It creates the database and a bridge token.
2. Give NinjaTrader the token, copy the AddOn and the chart renderer into NinjaTrader, and compile them in the NinjaScript Editor. Copying and compiling are the one part you do by hand.
3. Add the renderer indicator to a chart, open this folder in Claude Code, and ask for a drawing.

**[SETUP.md](SETUP.md)** covers each step in full, with a check after every one. It is written so Claude can walk through the setup with you.

## Documentation

- [SETUP.md](SETUP.md): install, connect NinjaTrader, first drawing, troubleshooting.
- [TOOLS.md](TOOLS.md): every tool, the instrument and session model, and how data moves.
- [TRADING.md](TRADING.md): the order path and its gates. Read it before enabling trading.
- [BUILD-YOUR-OWN.md](BUILD-YOUR-OWN.md): add your own private tools on top.
- [examples/python/](examples/python/README.md): a Python bot that reads the live feed and places bracket orders.
- [CLAUDE.md](CLAUDE.md): the rules AI agents follow when working in this repo.

## Development

```bash
npm test             # more than 1,400 tests; none need NinjaTrader
npm run typecheck
```

Tests run against a throwaway database, never your cache. Tool handlers share one shape: `createXHandler(deps)` for testing and `registerX(server)` to wire the real dependencies. [`src/tools/draw.ts`](src/tools/draw.ts) is a good one to copy.

```
src/
  bridge/         WebSocket server, wire protocol, ingest, /feed channel for bots
  core/           session-day math, instruments, cache fill and validation
  live/           live bar and position feeds
  execution/      the order path: gates, audit, ExecutionService
  tools/          MCP tool handlers
  hub/            the shared process every conversation attaches to
  trade-source/   NinjaTrader.sqlite reader and round-trip pairing
  nt8-lake/       tick history store
ninja-addon/      the C# AddOn and chart renderer
examples/python/  feed client, bracket-order broker and a runnable bot
test/             cross-cutting suites; unit tests sit next to the code
```

## Building on top

The repo is open-core. Everything here is the public base: the bridge, cache, live feeds, session math, drawing, trade import and order gateway. Your own strategy logic goes in a gitignored `src/private/` module that imports the base and registers its own tools; [BUILD-YOUR-OWN.md](BUILD-YOUR-OWN.md) scaffolds one. Public code never imports private, and a fresh clone builds and tests without it.

For backtesting, see [bedivere](https://github.com/WelokkDev/bedivere), my Python engine: one loop runs both the backtest and the live session, so what you test is what you deploy.

## Status

I trade futures with this every day. It is a personal project under active development, so know its limits:

- Futures only, priced in US dollars.
- Setup is documented for Claude Code only.
- There is no CI yet; the tests run locally.
- Order placement is the newest part. [TRADING.md](TRADING.md#known-limitations-phase-2) lists what it leaves out.
- BUILD-YOUR-OWN.md takes you to a first custom tool. Wiring a live-feed consumer into a private module isn't written up yet.

## License

MIT. See [LICENSE](LICENSE).
