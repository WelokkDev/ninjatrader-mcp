// Deploy skew: an old AddOn ignores ops it doesn't know, so fail fast instead of
// waiting out the timeout.

/** An AddOn that predates `caps` supported exactly one write op. */
export const PRE_CAPS_ADDON_CAPS: readonly string[] = ["place_order"];

/** Advertised once the AddOn converts times through NT8's own zone; older AddOns assumed US Eastern. */
export const NT8_ZONE_CAP = "times.nt8_zone";

/** Advertised once the AddOn sends bars_rebuilt when NT8 re-creates a live subscription. */
export const BARS_REBUILT_CAP = "subscribe_bars.v2";

/** Advertised once resolve_instrument_result carries NT8's definition of the root (`master`). */
export const INSTRUMENT_MASTER_CAP = "resolve_instrument.master";

/** Advertised once the AddOn reads a rectangle's edges as top/bottom and clears as clear_drawings. */
export const DRAW_V2_CAP = "draw.v2";

export const RECOMPILE =
  "recompile: copy every ninja-addon/addons/mcp-bridge*.cs into NT8 and press F5 in the NinjaScript Editor";

// Windows ids. A regex on "Eastern" would also match Sydney and Cancun.
const EASTERN_ZONE_IDS: ReadonlySet<string> = new Set(["Eastern Standard Time", "US Eastern Standard Time"]);

export function isEasternZoneId(id: string): boolean {
  return EASTERN_ZONE_IDS.has(id);
}

/** Hello `caps`: undefined until the hello arrives, null when disconnected or pre-caps. */
export type AddonCaps = string[] | null | undefined;

export function capsError(op: string, caps: AddonCaps): string | null {
  if (caps === undefined) {
    return `the AddOn has connected but not sent its hello yet — call ${op} again in a moment`;
  }
  const supported = caps ?? PRE_CAPS_ADDON_CAPS;
  if (supported.includes(op)) return null;
  return `the connected AddOn does not support ${op} — ${RECOMPILE}`;
}

/** Non-null when an AddOn that assumes Eastern is connected to an NT8 known to run in another zone. */
export function staleZoneError(
  caps: readonly string[] | null | undefined,
  timeZone: string | null | undefined,
): string | null {
  if (caps?.includes(NT8_ZONE_CAP)) return null;
  if (!timeZone || timeZone.startsWith("unknown") || isEasternZoneId(timeZone)) return null;
  return (
    `NT8's time zone is "${timeZone}" but the connected AddOn converts bar times as US Eastern, ` +
    `so every bar it sends is stamped wrong — ${RECOMPILE}`
  );
}

/** Non-null when the connected AddOn would draw a rectangle at price 0 and ignore clear_drawings. */
export function staleDrawError(caps: AddonCaps): string | null {
  if (caps === undefined) return "the AddOn has connected but not sent its hello yet — try again in a moment";
  if (caps?.includes(DRAW_V2_CAP)) return null;
  return (
    "the connected AddOn predates the current drawing messages — copy every ninja-addon/addons/mcp-bridge*.cs " +
    "and ninja-addon/indicators/mcp-renderer.cs into NT8 and press F5 in the NinjaScript Editor"
  );
}

/** Non-null when the connected AddOn re-creates live subscriptions without telling the server. */
export function silentRebuildWarning(caps: readonly string[] | null | undefined): string | null {
  if (caps?.includes(BARS_REBUILT_CAP)) return null;
  return (
    "the connected AddOn re-creates live bar subscriptions after a feed reconnect or rollover without " +
    `saying so, so bars lost there are never asked for and live_feed_status shows no gap — ${RECOMPILE}`
  );
}
