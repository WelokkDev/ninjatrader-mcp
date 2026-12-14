import { etDayStart, isValidTimezone } from "../time.js";
import { WEEKDAY_NAMES } from "./navigation.js";
import { compareWithNt8Hours, minutesOfHhmm, type Nt8Hours } from "./nt8-hours.js";
import { dailyStampDay, makeSessionDayResolver } from "./session-day.js";
import type { SessionSpan, SessionTemplate, Weekday } from "./types.js";
import { WINDOWS_TO_IANA } from "./windows-zones.js";

const DAY = 1440;
const WEEK = 7 * DAY;

/** Keeps learned templates apart from the built-in ones in session_calendar. */
export const LEARNED_TEMPLATE_PREFIX = "nt8:";

export function learnedTemplateName(nt8TradingHours: string): string {
  return LEARNED_TEMPLATE_PREFIX + nt8TradingHours;
}

export function isLearnedTemplateName(name: string): boolean {
  return name.startsWith(LEARNED_TEMPLATE_PREFIX);
}

export function ianaZoneFor(nt8ZoneId: string): string | null {
  const mapped = WINDOWS_TO_IANA[nt8ZoneId];
  if (mapped !== undefined) return mapped;
  return nt8ZoneId.includes("/") && isValidTimezone(nt8ZoneId) ? nt8ZoneId : null;
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function clock(minutes: number): string {
  return minutes === DAY ? "24:00" : `${pad2(Math.floor(minutes / 60))}:${pad2(minutes % 60)}`;
}

function mod(n: number, m: number): number {
  return ((n % m) + m) % m;
}

// Two weeks, so the check runs on both sides of daylight saving.
const PROBE_WEEK_STARTS = ["2026-01-11", "2026-07-12"];

function probeLabel(weekStart: string, weekday: number): string {
  const d = new Date(`${weekStart}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + weekday);
  return d.toISOString().slice(0, 10);
}

/**
 * The server's session template for an NT8 trading-hours template, or why it
 * cannot model one: a template is taken whole or refused, never approximated.
 */
export function templateFromNt8Hours(nt8: Nt8Hours): { template: SessionTemplate } | { error: string } {
  const refuse = (why: string) => ({ error: `NT8 trading hours '${nt8.template}': ${why}` });

  const timezone = ianaZoneFor(nt8.timeZone);
  if (timezone === null) {
    return refuse(`time zone "${nt8.timeZone}" has no IANA name in the server's table`);
  }
  if (nt8.sessions.length === 0) return refuse("it lists no sessions");

  const byTradingDay = new Map<number, number>();
  for (const s of nt8.sessions) byTradingDay.set(s.tradingDay, (byTradingDay.get(s.tradingDay) ?? 0) + 1);
  for (const [day, n] of byTradingDay) {
    if (n > 1) {
      return refuse(
        `trading day ${WEEKDAY_NAMES[day] ?? day} has ${n} sessions (a pause inside the day), which the server cannot model yet`,
      );
    }
  }

  const spans: Array<SessionSpan & { open: number; close: number }> = [];
  for (const s of nt8.sessions) {
    const begin = minutesOfHhmm(s.beginTime);
    let end = minutesOfHhmm(s.endTime);
    const days = [s.beginDay, s.endDay, s.tradingDay];
    if (begin === null || end === null || begin === DAY || days.some((d) => !Number.isInteger(d) || d < 0 || d > 6)) {
      return refuse(`session row unreadable: ${JSON.stringify(s)}`);
    }
    let closeDay = s.endDay;
    if (end === 0) {
      closeDay = mod(s.endDay - 1, 7);
      end = DAY;
    }
    const row = `${WEEKDAY_NAMES[s.beginDay]} ${clock(begin)} → ${WEEKDAY_NAMES[s.endDay]} ${clock(end === DAY ? 0 : end)}`;
    if (closeDay !== s.tradingDay) {
      return refuse(
        `the session ${row} belongs to trading day ${WEEKDAY_NAMES[s.tradingDay]}, not the day it closes; the server names a session-day by its close`,
      );
    }
    const open = s.beginDay * DAY + begin;
    const length = mod(closeDay * DAY + end - open, WEEK);
    // sessionDayRange walks back whole days from the close; a span it would place elsewhere is refused.
    if (length === 0 || length !== mod(closeDay - s.beginDay, 7) * DAY + end - begin) {
      return refuse(`the session ${row} does not fit within one week`);
    }
    spans.push({
      openWeekday: s.beginDay as Weekday,
      openTime: clock(begin),
      closeWeekday: closeDay as Weekday,
      closeTime: clock(end),
      open,
      close: open + length,
    });
  }

  // Each session must open at or after the close of the one before it.
  spans.sort((a, b) => mod(a.close, WEEK) - mod(b.close, WEEK));
  for (let i = 0; i < spans.length; i++) {
    const prev = spans[(i + spans.length - 1) % spans.length];
    const next = spans[i];
    if ((mod(next.close - prev.close, WEEK) || WEEK) < next.close - next.open) {
      return refuse(`the sessions closing ${WEEKDAY_NAMES[prev.closeWeekday]} and ${WEEKDAY_NAMES[next.closeWeekday]} overlap`);
    }
  }

  const template: SessionTemplate = {
    name: learnedTemplateName(nt8.template),
    nt8TradingHours: nt8.template,
    description: `NinjaTrader trading hours '${nt8.template}' (${timezone})`,
    timezone,
    spans: spans.map(({ openWeekday, openTime, closeWeekday, closeTime }) => ({
      openWeekday,
      openTime,
      closeWeekday,
      closeTime,
    })),
  };

  // Also catches a zone mapped to a place with another UTC offset or daylight-saving rule.
  const differences = compareWithNt8Hours(template, nt8);
  if (differences.length > 0) {
    return refuse(`the server's reading disagrees with NT8: ${differences.join("; ")}`);
  }

  // The AddOn sends a Day bar as its trading date at 00:00 US Eastern, and ingest files it by that
  // instant: it must land on the bar's own session-day.
  const resolveDay = makeSessionDayResolver(template);
  for (const weekStart of PROBE_WEEK_STARTS) {
    for (const span of template.spans) {
      const label = probeLabel(weekStart, span.closeWeekday);
      const filed = dailyStampDay(etDayStart(label), resolveDay);
      if (filed?.day.label !== label) {
        return refuse(
          `NT8's daily bar for ${WEEKDAY_NAMES[span.closeWeekday]} ${label} (its date at 00:00 US Eastern) ` +
            (filed === null ? "falls outside every session-day" : `would be filed under ${filed.day.label}`) +
            `, so 1d bars could not be filed; this needs the AddOn to send Day bars as dates`,
        );
      }
    }
  }

  return { template };
}
