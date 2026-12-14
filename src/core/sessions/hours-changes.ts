import type { Database } from "better-sqlite3";
import { formatLocalDateTime } from "../time.js";
import { WEEKDAY_NAMES } from "./navigation.js";
import type { SessionTemplate } from "./types.js";

// A learned template follows NinjaTrader's trading hours. When they change, the
// session-days of days already cached change with them; this is the record of
// it that the tools show.

export interface HoursChange {
  /** The server's template the new hours belong to. */
  template: string;
  /** Set when NT8 moved one symbol to other trading hours; null = every symbol on `template`. */
  symbol: string | null;
  changedAt: number;
  before: string;
  after: string;
}

export function describeHours(template: SessionTemplate): string {
  const spans = template.spans.map(
    (s) => `${WEEKDAY_NAMES[s.openWeekday]} ${s.openTime} → ${WEEKDAY_NAMES[s.closeWeekday]} ${s.closeTime}`,
  );
  return `${spans.join(", ")} (${template.timezone})`;
}

export function recordHoursChange(db: Database, change: HoursChange): void {
  db.prepare(
    `INSERT INTO nt8_hours_changes (template, symbol, changed_at, before, after) VALUES (?, ?, ?, ?, ?)`,
  ).run(change.template, change.symbol, change.changedAt, change.before, change.after);
}

const MAX_SHOWN = 3;

export interface HoursChangeNotice {
  note: string;
  changes: Array<{ at: string; before: string; after: string }>;
}

/**
 * The changes that came after `firstDayEndUnix`, the close of the earliest day
 * being read: that day was traded, and may have been cached, under other hours.
 */
export function hoursChangeNotice(
  db: Database,
  symbol: string,
  template: SessionTemplate,
  firstDayEndUnix: number,
): HoursChangeNotice | undefined {
  const rows = db
    .prepare(
      `SELECT changed_at AS changedAt, before, after FROM nt8_hours_changes
        WHERE changed_at > ? AND (symbol = ? OR (symbol IS NULL AND template = ?))
        ORDER BY changed_at DESC LIMIT ${MAX_SHOWN}`,
    )
    .all(firstDayEndUnix, symbol, template.name) as Array<Pick<HoursChange, "changedAt" | "before" | "after">>;
  if (rows.length === 0) return undefined;
  return {
    note:
      "NinjaTrader's trading hours for this symbol changed after the earliest of these days closed. " +
      "Its session-days now follow the new hours, and each day's 1d bar is fetched again once.",
    changes: rows.map((r) => ({
      at: `${formatLocalDateTime(r.changedAt, template.timezone)} ${template.timezone}`,
      before: r.before,
      after: r.after,
    })),
  };
}
