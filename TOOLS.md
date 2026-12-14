# Tool reference

Every MCP tool the server registers, what the data model looks like, and how data moves between Claude, the server and NinjaTrader 8. For installation see [SETUP.md](SETUP.md); for orders see [TRADING.md](TRADING.md).

- [Which tools are registered](#which-tools-are-registered)
- [Market data](#market-data)
- [Live streaming](#live-streaming)
- [Chart drawing and reads](#chart-drawing-and-reads)
- [Trade import](#trade-import)
- [Tick history](#tick-history)
- [Order placement and management](#order-placement-and-management-default-off)
- [Instruments and timeframes](#instruments-and-timeframes)
- [How data moves](#how-data-moves)
- [Scripts](#scripts)

## Which tools are registered

The public server (`build/index.js`) registers 28 tools by default (27 with `NT_NO_HUB=1`: `list_sessions` is hub-only), plus `tick_fetch_probe` with `NT_TICK_PROBE=1`. The six write tools appear conditionally: `place_order` / `place_oco` / `change_order` only when trading is enabled at startup, `cancel_order` / `cancel_all` / `flatten` whenever any account is allow-listed (so a kill-switch restart keeps orders manageable).

**Toolsets.** The surface is chosen once at startup with `NT_TOOLSETS` (comma-separated; unset or `all` registers everything). `core` is always on. `live-feeds` holds `subscribe_live_bars` / `unsubscribe_live_bars` / `live_feed_status` / `subscribe_live_positions` / `unsubscribe_live_positions`, which bots and algo work need. A discretionary trader on Claude Desktop can set `NT_TOOLSETS=core` and lose nothing: `get_candles` refetches the forming session on its own and `get_positions` works without the position feed. An unknown name serves everything and logs a warning with the valid list, so a typo never hides tools.

## Market data

| Tool | Summary |
|---|---|
| `get_candles` | OHLCV for `(symbol, timeframe, start, end)` session-day range from the cache, auto-filling missing days from NT8. **Fail-closed:** if the range's expected bar count exceeds `limit` (default 500) it refuses rather than silently truncating, and every response reports expected vs. actual counts plus per-day validation. The sub-minute TFs are dense — per session-day roughly 82,800 buckets at `1s`, 16,560 at `5s`, 5,520 at `15s` — and always need an explicit `limit`, as does `1m` (~1,380 per session-day). They are also sparse: NT8 emits no bar for a bucket that saw no tick, so a legitimate `1s` day returns well under its full grid. |
| `resolve_session_days` | Pure calendar math: converts a date range or a relative anchor (`today`, `last-week`, `last-n-sessions`, …) into exact session days with ET spans, unix bounds, and per-timeframe bar-count estimates. Fetches nothing. Holidays/early closes come from the session calendar synced from NT8; `holidaysModeled: false` flags a calendar-blind template. |
| `prefetch_candles` / `prefetch_status` / `prefetch_cancel` | Bulk history pull in the background, one NT8 request at a time, verifying each day against the cache. Already-complete days are skipped, so re-issuing resumes rather than redoes. Jobs live in server memory and don't survive a restart — check `prefetch_status` for failed days. |

**How a day is judged.** Candle fetching is validated and fails closed — it refuses rather than hand you partial or misaligned data. A closed day counts only once it has been fetched from NinjaTrader after its close, so a read made mid-session can't leave it short. Each closed day is then checked against NinjaTrader's daily bar for it: a day whose volume falls more than 0.5% short of that bar, or whose high or low doesn't reach it, is flagged. Highs and lows are compared on as-traded bars only: back-adjusted prices shift at every roll, so those days are checked by volume. A bucket with no bar is not a gap by itself, so a quiet instrument needs no special setup. A day that passes without a daily bar fetched after its close is served and listed as unverified.

## Live streaming

The three bar-feed tools and the two position-feed tools form the `live-feeds` toolset; `get_positions`, `connect_feed` and `list_sessions` are `core`.

| Tool | Summary |
|---|---|
| `subscribe_live_bars` / `unsubscribe_live_bars` | Stream live **closed** bars for a symbol into the candle cache (raw TFs: `5m` default, `15m`, `1m`, and `15s`/`5s`/`1s` on demand). Answers with the truth from NT8 — `acked` plus the resolved contract — not just "message sent". Persists across restarts, replays on reconnect, gap-heals automatically. |
| `live_feed_status` | Per-subscription health: acked state, contract, lag, dup/out-of-order/gap counters, heals in flight, `/feed` consumer count, position-feed health. |
| `get_positions` | Read-only open positions per account (sim vs. live never merged): average entry, working stops/targets matched into dollar risk and R, unrealized P&L with its price source and age. Disconnected ⇒ `stale: true`, treated as *unknown*, never as flat. |
| `subscribe_live_positions` / `unsubscribe_live_positions` | Sparse event feed (fills, order changes, position transitions) with full-snapshot self-heal; adds per-trade age, fill history, and MAE/MFE to `get_positions`. |
| `connect_feed` | Connect one of NT8's connections by name and wait until orders and market data are both green; does nothing if they already are, and waits for NT8 when it is already reconnecting. A failure returns NT8's own error, and the result lists every connection's state. Can be run from a script: [SETUP.md](SETUP.md) step 12. |
| `list_sessions` | Every conversation attached to the hub and what each holds — bar subscriptions, running prefetch jobs, drawings, idle time — plus the hub process and whether it is serving an older build than the one on disk. |

**For bots and dashboards** the same port serves a push channel, `ws://127.0.0.1:9472/feed`: bars in, orders out. [`examples/python/`](examples/python/README.md) documents it and ships a client to start from.

## Chart drawing and reads

| Tool | Summary |
|---|---|
| `draw` | Draw a primitive on the NT8 chart: `rectangle` (`top`, `bottom`), `hline`, `vline`, `text`, or `riskreward` (entry plus a stop or a target, and a ratio), with optional style (`color`, `opacity`, `label`). |
| `clear_drawings` | Remove drawn primitives: by id, everything with `all: true`, or — the default — only what this conversation drew; optionally scoped to one symbol. |
| `get_drawings` | Read the drawing tools on your charts, including the ones you drew by hand: tool type, anchors (price and time), and for a Risk/Reward tool its entry, stop, target and ratio. |
| `list_open_charts` | Enumerate open NT8 charts/tabs and their symbols. |
| `navigate_chart` | Programmatic Go To: scroll a chart to a date/time (centered or right-aligned) and/or zoom to a bar count; selects the tab, focuses the window, and reports the resulting visible range. Only reaches what the chart has loaded — `clamped: true` in the response means increase the chart's Days To Load. |
| `list_chart_indicators` | Discover the indicators on your open charts: identity, the indicator's own configured parameters, plot styling, readable depth, and an `id` handle. Step 1 of the two-step indicator read. |
| `read_indicator_values` | Read one indicator's computed plot values — by `id` (preferred) or a `name` + params selector — as the last N points or a `from`/`to` unix range. |
| `set_indicator_params` | Change one indicator's settings — the same names `list_chart_indicators` reports — then rebuild it through the chart's own reload command so the change reaches history. |

Drawings survive chart reloads: the AddOn retains every draw command per symbol and the renderer replays them when a chart's data series reloads. All drawing tools fail closed with a clear message when NT8 is not connected.

**Reading indicators is discover-then-poll:** call `list_chart_indicators` once for an `id`, then poll `read_indicator_values` with it — the poll is lean (values only, no reflection). An `id` is stable within a session but a chart reload or timeframe switch recreates indicators and invalidates it; the read then answers `found: false` (a normal outcome, not an error) and you re-discover. Value timestamps use the same unix-seconds convention as `get_candles`, so points line up 1:1 with candles. When a plot's `availableFrom`/`availableTo` are narrower than the range you asked for, you hit that indicator instance's value-retention wall (`readableDepth`, usually NT8's default 256 bars) rather than a gap in the chart — the response reports the chart's own loaded window alongside, so the two are distinguishable. Both tools are strictly read-only; `set_indicator_params` is the only write, and neither tool can add or remove an indicator.

**Writing a setting takes a rebuild.** NT8 only applies a changed setting by re-running the indicator over history — what the Indicators dialog's Apply does — and exposes no API for it, so the tool drives whatever reload command the chart itself binds, and reports a rebuild it cannot confirm rather than claiming success.

## Trade import

Read from NinjaTrader's own database; the bridge is not involved.

| Tool | Summary |
|---|---|
| `get_trades` | Return imported live trades in `[from, to]`, optionally for one `account`; ingests from NinjaTrader on demand when the range is empty or `sync: true`. Each trade carries `quantity` (peak position) and `filledQuantity` (contracts traded each way, which P&L multiplies by). |
| `sync_trades` | Explicit refresh: ingest NT executions for a range, return `{fetched, inserted, filled, mismatched}`. Optional per-call `account` override. |

The importer copies `NinjaTrader.sqlite` (plus WAL/SHM) to a temp snapshot, integrity-checks it, and reads via a 4-table join. Trade side comes from `Orders.OrderAction` — fail-closed, never guessed. Executions are FIFO-paired into round trips per (account, symbol) over the **full** execution history, handling scale-ins, partial exits, and position flips; the requested range only filters the paired output. Imports dedupe on `(source, external_id)`. A re-sync fills in columns older rows are missing but never overwrites a stored value; a stored row that no longer matches what NT8 reports is left untouched and flagged. Only closed round trips are imported (v1).

## Tick history

Whole session-days of NT8 tick data — every print and every best bid or ask change — stored in a local tick lake. Optional; skip it if candles are all you need. Setup is [SETUP.md](SETUP.md) step 13.

| Tool | Summary |
|---|---|
| `prefetch_ticks` / `prefetch_ticks_status` / `prefetch_ticks_cancel` | Fetch session-days of ticks in the background and return the plan at once: the contract for each day and whether it is pending, already held, not yet closed or a holiday. A day is stored only when the fetch proves it whole. The AddOn refuses while any account holds a position or working order. |
| `tick_lake_status` | One line per session-day the lake holds or lacks: its tier (RAW < CLEAN < GOLD), failing checks, or missing / closed. |
| `tick_lake_show` | The review sheet for one stored session-day: every check with its numbers, facts per stream, and the files behind it. |
| `tick_fetch_probe` | Diagnostic, registered only with `NT_TICK_PROBE=1`: fetches a day or two and reports sizes and timings without storing anything. |

## Order placement and management (default-off)

| Tool | Summary |
|---|---|
| `place_order` | Submit a single order (Market / Limit / Stop / StopLimit; Day / Gtc / Ioc) to an allow-listed account. **Absent from the tool surface entirely unless trading was enabled at startup.** An ack means NT8 accepted the submit — not a fill; confirm with `get_positions`. |
| `place_oco` | Place a protective stop + profit target as one atomic OCO exit pair; when one leg completes, NT8 cancels the sibling. Full trading gate (a triggered exit on a flat account opens a position). |
| `change_order` | Amend a working order in place (qty / limit / stop) — no cancel+replace gap, prices tick-rounded, effective values echoed. Full trading gate. |
| `cancel_order` | Cancel one working order by `clientOrderId`. **Risk-reducing: allow-list-gated only — works while trading is disabled.** |
| `cancel_all` | Cancel every working order for an instrument on an account — including manually placed ones. Risk-reducing. |
| `flatten` | Panic button: cancel all working orders AND close the position at market for the instrument. Risk-reducing. |

Read [TRADING.md](TRADING.md) before enabling anything.

## Instruments and timeframes

Fifteen futures are built in, each bound to a session template in `src/core/sessions/registry.ts`:

| Symbols | Session template |
|---|---|
| ES, NQ, YM, RTY, MES, MNQ, MYM, M2K | CME US Index Futures ETH (Sun 18:00 → Fri 17:00 ET, daily 17:00–18:00 maintenance gap) |
| CL, MCL | NYMEX Energy ETH |
| GC, MGC, SIL | COMEX Metals ETH |
| M6A, M6E | CME FX Futures ETH |

Any other future NinjaTrader defines is learned from NinjaTrader the first time a tool is asked for it: its tick size, point value and trading hours come from NT8's own instrument definition and are saved in the cache database, so cached data stays readable while NT8 is off. A symbol is refused, with the reason, when it is not a future, is not priced in US dollars, or has trading hours the session model can't represent. A built-in entry wins over NT8's definition, and the server logs any difference between the two.

Timeframes: `1s`, `5s`, `15s`, `1m`, `5m`, `15m`, `30m`, `1h`, `2h`, `4h`, `8h`, `1d`. Raw streams from NT8 are `1s`, `5s`, `15s`, `1m`, `5m`, `15m` and `1d` (seconds history is shallow provider-side, and shallower the finer the TF — subscribe/prefetch on demand); 30m–8h are derived from 15m per session day. `1d` is one bar per session-day, close-stamped, fetched but never streamed live. Timestamps are unix seconds, **close-stamped**. Session days are computed in each instrument's exchange time zone (US Eastern for the built-ins), with DST-safe math throughout.

All bar-count and range logic goes through the session-day model (`src/core/sessions/`) — weekends and the maintenance break are handled structurally. Exchange holidays and early closes sync from NT8's own Trading Hours calendars on every AddOn `hello` (a bootstrap set of 2026–2027 CME holidays ships offline), and `resolve_session_days` reports `holidaysModeled` per template so calendar-blind math is never silent. Each built-in template also names the NT8 Trading Hours template its bars are fetched under (`nt8TradingHours` in `src/core/sessions/templates.ts`); the same `hello` compares the two sets of hours and reports any difference in the server log and under `nt8Hours` in `resolve_session_days`.

## How data moves

```
                    ┌──────────────────────────┐
                    │  Claude (MCP client)     │
                    └────────────┬─────────────┘
                                 │  MCP over stdio
                                 ▼
  ┌──────────────────────────────────────────────────────────────────┐
  │  ninjatrader-mcp (Node.js process)                               │
  │                                                                  │
  │   MCP tools (src/tools/) — 27 always-on tools, plus:             │
  │     6 write tools (place/oco/change when trading is enabled;     │
  │     cancel/cancel_all/flatten when accounts are allow-listed)    │
  │     list_sessions (registered by the hub itself)                 │
  │                                                                  │
  │   Bridge (src/bridge/)          SQLite (data/candles.db, WAL)    │
  │   - WS server on 127.0.0.1:9472 - candles (1s/5s/15s/1m/5m/15m,  │
  │   - Bearer-token auth             1d raw; 30m–8h from 15m)       │
  │   - one active NT8 client       - trades ledger                  │
  │   - /feed push channel          - live subscriptions, positions  │
  │     for local bots              - order-submission audit         │
  │                                                                  │
  │   Live runtime (src/live/)      Execution (src/execution/)       │
  │   - subscription registry       - one submit path:               │
  │   - bar recorder + gap healer     ExecutionService.submit()      │
  │   - position feed               - fail-closed gate + audit       │
  │                                                                  │
  │   src/private/ (gitignored, yours)                               │
  │   - your decision engine, strategies, tools — composed           │
  │     per BUILD-YOUR-OWN.md                                        │
  └───────┬────────────────────────────▲──────────────────┬──────────┘
          │  WebSocket (loopback only) │                  │ read-only
          │  hello/heartbeat ·         │                  │ snapshot copy
          │  request_candles ·         │                  ▼
          │  live bar & position       │        ┌────────────────────┐
          │  streams · draw/clear ·    │        │ NinjaTrader.sqlite │
          │  order submit (gated)      │        │ (NT8's own trade   │
          ▼                            │        │  store; no bridge  │
  ┌───────────────────────────────────┴──────┐ │  involved)         │
  │  NinjaTrader 8 (Windows)                 │ └────────────────────┘
  │  ├─ addons/mcp-bridge*.cs                │
  │  │   WS client; serves candles; streams  │
  │  │   live bars + positions; retains draw │
  │  │   commands; gated order submit        │
  │  └─ indicators/mcp-renderer.cs           │
  │      renders bridge drawings on charts   │
  └──────────────────────────────────────────┘
```

1. **MCP client → server (stdio).** Claude invokes a tool; handlers run in-process in the Node server. stdout is reserved for the MCP protocol — all logging goes to stderr.
2. **Server ↔ NT8 (WebSocket).** The bridge is a WebSocket *server* bound to `127.0.0.1:9472`; the NT8 AddOn dials out to it with `Authorization: Bearer <token>`. Nothing reaches in from the internet. One NT8 client at a time (a second connection gets 409). The AddOn heartbeats every 10s; the server drops the connection after 30s of silence and the AddOn reconnects with backoff.
3. **Historical fill.** `get_candles` classifies every session day in the requested range (complete / partial / empty / flagged / in-progress) and fetches each incomplete day from NT8 as its own `request_candles` window — windows are deliberately not merged, so one slow day can't poison the range. Responses ingest idempotently even after the 30s request timeout ("late heal"). `prefetch_candles` does the same in the background for bulk history. A day NinjaTrader already answered for after its close is "flagged" rather than fetched again when it still disagrees with its daily bar; `prefetch_candles` with `refetch: true` asks again.
4. **Live fill.** `subscribe_live_bars` streams closed bars from NT8 straight into the same cache `get_candles` reads — 30m–8h derive automatically on 15m closes. Subscriptions persist across server restarts, replay on every NT8 reconnect, and missed bars heal automatically via `request_candles`. Local bots can consume the same stream over `ws://127.0.0.1:9472/feed` with the same bearer token.
5. **Positions (read-only).** `get_positions` and the position event feed observe accounts — fills, order changes, position transitions, with snapshot self-heal on reconnect. When NT8 is disconnected the answer is marked stale, never assumed flat.
6. **Trade import (no bridge).** `get_trades` / `sync_trades` read NinjaTrader's own `NinjaTrader.sqlite` directly — via a temp snapshot copy, never the live file — pair executions into round-trip trades, and store them in the ledger.
7. **Orders (default-off).** There is exactly one write path — `ExecutionService` (place, OCO exit pairs, change, cancel, cancel-all, flatten) — behind three independent fail-closed gates (tool registration, runtime config, and a C#-side gate the server can't recompile away). Risk-reducing ops (cancel/flatten) are allow-list-only so they keep working through a kill-switch. Every attempt is audited. See [TRADING.md](TRADING.md).

## Scripts

| Script | Purpose |
|---|---|
| `npm start` / `npm stop` / `npm run status` | Run, stop, or inspect the hub: the one process that owns the NT8 bridge, the cache and the live feeds. |
| `npm run seed` | Load `data/sample/*_15m.csv` into the cache and derive higher timeframes. |
| `npm run rebuild-bars` | Delete every cached bar and contract record, with no confirmation. Recent history refills on demand; seconds history older than your data provider still serves does not come back. |
| `npm run dump-bars` | Print cached bars for a symbol/day-range in ET for eyeballing against NT8. |
| `npm run connect-feed` | Call `connect_feed` through the hub (starting it if needed), for a scheduler or script. Exit 0 connected, 1 failed, 2 no hub. |
| `npm run nt8-lake` | Work with the tick lake from the command line: ingest, status, show, verify, recheck. Run it bare for usage. |
| `npm run inspect` | Open the MCP inspector against the built server. |

`src/scripts/` also contains dev harnesses that fake the NT8 side of the bridge (`fake-nt-candles.ts`, `fake-nt-handshake.ts`, `fake-nt-listen.ts`) and a standalone bridge REPL (`bridge-only.ts`).
