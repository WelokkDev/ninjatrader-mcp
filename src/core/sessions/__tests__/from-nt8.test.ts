import { describe, expect, it } from "vitest";
import { templateFromNt8Hours } from "../from-nt8.js";
import type { Nt8Hours, Nt8Session } from "../nt8-hours.js";
import { sessionDayRange } from "../session-day.js";
import { CME_US_INDEX_FUTURES_ETH } from "../templates.js";

const DAYS: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

// Rows as NT8 lists them: "Sun 1700 Mon 1600 Mon" = begin, end, trading day.
function rows(...specs: string[]): Nt8Session[] {
  return specs.map((spec) => {
    const [bd, bt, ed, et, td] = spec.split(" ");
    return { beginDay: DAYS[bd], beginTime: +bt, endDay: DAYS[ed], endTime: +et, tradingDay: DAYS[td] };
  });
}

function hours(template: string, timeZone: string, utcOffsetMinutes: number, observesDst: boolean, sessions: Nt8Session[]): Nt8Hours {
  return { template, timeZone, utcOffsetMinutes, observesDst, sessions };
}

const CENTRAL = (template: string, sessions: Nt8Session[]) => hours(template, "Central Standard Time", -360, true, sessions);

// NT8's shipped "CBOT Interest Rate ETH" (ZN, ZB).
const CBOT_RATES = CENTRAL(
  "CBOT Interest Rate ETH",
  rows("Sun 1700 Mon 1600 Mon", "Mon 1700 Tue 1600 Tue", "Tue 1700 Wed 1600 Wed", "Wed 1700 Thu 1600 Thu", "Thu 1700 Fri 1600 Fri"),
);

function derive(nt8: Nt8Hours) {
  const r = templateFromNt8Hours(nt8);
  if ("error" in r) throw new Error(r.error);
  return r.template;
}

describe("templateFromNt8Hours", () => {
  it("models CBOT rates in NT8's own zone, under its own template name", () => {
    const t = derive(CBOT_RATES);
    expect(t.name).toBe("nt8:CBOT Interest Rate ETH");
    expect(t.nt8TradingHours).toBe("CBOT Interest Rate ETH");
    expect(t.timezone).toBe("America/Chicago");
    expect(t.spans[0]).toEqual({ openWeekday: 0, openTime: "17:00", closeWeekday: 1, closeTime: "16:00" });
    expect(t.spans).toHaveLength(5);
  });

  it("gives the same session-days as the built-in CME template, across both DST switches", () => {
    const t = derive(CBOT_RATES);
    for (const label of ["2026-03-06", "2026-03-09", "2026-03-10", "2026-10-30", "2026-11-02", "2026-11-03", "2026-12-14"]) {
      expect(sessionDayRange(label, t), label).toEqual(sessionDayRange(label, CME_US_INDEX_FUTURES_ETH));
    }
  });

  it("models a session that ends at midnight as closing at 24:00 on its trading day", () => {
    const t = derive(
      hours("Midnight close", "Eastern Standard Time", -300, true, rows("Sun 1800 Tue 0 Mon", "Tue 1800 Thu 0 Wed")),
    );
    expect(t.timezone).toBe("America/New_York");
    expect(t.spans[0]).toEqual({ openWeekday: 0, openTime: "18:00", closeWeekday: 1, closeTime: "24:00" });
  });

  // Back-to-back sessions: a day's 00:00 Eastern stamp is the previous day's close, so ingest
  // would file each daily bar one session-day early.
  it.each([
    ["Default 24 x 5", rows("Mon 0 Tue 0 Mon", "Tue 0 Wed 0 Tue", "Wed 0 Thu 0 Wed", "Thu 0 Fri 0 Thu", "Fri 0 Sat 0 Fri"), /daily bar for Tue 2026-01-13 .* would be filed under 2026-01-12/],
    ["Default 24 x 7", rows("Sun 0 Mon 0 Sun", "Mon 0 Tue 0 Mon", "Tue 0 Wed 0 Tue", "Wed 0 Thu 0 Wed", "Thu 0 Fri 0 Thu", "Fri 0 Sat 0 Fri", "Sat 0 Sun 0 Sat"), /daily bar for Sat 2026-01-17 .* would be filed under 2026-01-16/],
  ])("refuses NT8's %s, whose daily bars ingest would file a day early", (name, sessions, error) => {
    const r = templateFromNt8Hours(hours(name, "Eastern Standard Time", -300, true, sessions));
    expect(r).toEqual({ error: expect.stringMatching(error) });
  });

  it("refuses NT8's Agriculturals hours, which file a Friday session under Sunday", () => {
    const r = templateFromNt8Hours(
      CENTRAL(
        "CBOT Agriculturals ETH",
        rows("Fri 830 Fri 1205 Sun", "Sun 1900 Mon 1320 Mon", "Mon 1900 Tue 1320 Tue", "Tue 1900 Wed 1320 Wed", "Wed 1900 Thu 1320 Thu", "Thu 1900 Fri 1320 Fri"),
      ),
    );
    expect(r).toEqual({
      error: expect.stringMatching(/'CBOT Agriculturals ETH'.*belongs to trading day Sun, not the day it closes/),
    });
  });

  it("refuses a trading day with a pause inside it", () => {
    const r = templateFromNt8Hours(
      CENTRAL(
        "CME Cryptocurrency",
        rows("Sun 1600 Mon 1600 Mon", "Fri 1602 Sat 200 Sat", "Sat 400 Sat 1600 Sat", "Sat 1600 Sun 1600 Sun"),
      ),
    );
    expect(r).toEqual({ error: expect.stringMatching(/trading day Sat has 2 sessions/) });
  });

  it("refuses hours whose daily bar NT8 dates outside the session-day (Eurex)", () => {
    const r = templateFromNt8Hours(
      hours("Eurex Equity Index Futures", "Central Europe Standard Time", 60, true,
        rows("Mon 800 Mon 2200 Mon", "Tue 800 Tue 2200 Tue", "Wed 800 Wed 2200 Wed", "Thu 800 Thu 2200 Thu", "Fri 800 Fri 2200 Fri")),
    );
    expect(r).toEqual({ error: expect.stringMatching(/daily bar for Mon .* falls outside every session-day/) });
  });

  it("refuses a zone id it has no IANA name for", () => {
    const r = templateFromNt8Hours({ ...CBOT_RATES, timeZone: "Mars Standard Time" });
    expect(r).toEqual({ error: expect.stringMatching(/"Mars Standard Time" has no IANA name/) });
  });

  it("refuses when the mapped zone's offset is not the one NT8 reports", () => {
    const r = templateFromNt8Hours({ ...CBOT_RATES, utcOffsetMinutes: -300 });
    expect(r).toEqual({ error: expect.stringMatching(/disagrees with NT8: Mon opens/) });
  });

  it("refuses overlapping sessions", () => {
    const r = templateFromNt8Hours(CENTRAL("Overlap", rows("Sun 1700 Mon 1600 Mon", "Mon 1500 Tue 1600 Tue")));
    expect(r).toEqual({ error: expect.stringMatching(/sessions closing Mon and Tue overlap/) });
  });
});
