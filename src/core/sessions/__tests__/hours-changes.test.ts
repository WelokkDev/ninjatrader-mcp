import { beforeEach, describe, expect, it } from "vitest";
import Database from "better-sqlite3";
import { initializeSchema } from "../../../db/schema.js";
import { describeHours, hoursChangeNotice, recordHoursChange } from "../hours-changes.js";
import type { SessionTemplate } from "../types.js";

const RATES: SessionTemplate = {
  name: "nt8:CBOT Interest Rate ETH",
  nt8TradingHours: "CBOT Interest Rate ETH",
  timezone: "America/Chicago",
  spans: [
    { openWeekday: 0, openTime: "17:00", closeWeekday: 1, closeTime: "16:00" },
    { openWeekday: 1, openTime: "17:00", closeWeekday: 2, closeTime: "16:00" },
  ],
};

const T = Date.UTC(2026, 10, 20) / 1000;
let db: Database.Database;

beforeEach(() => {
  db = new Database(":memory:");
  initializeSchema(db);
});

describe("hours changes", () => {
  it("describes a template's hours on one line", () => {
    expect(describeHours(RATES)).toBe("Sun 17:00 → Mon 16:00, Mon 17:00 → Tue 16:00 (America/Chicago)");
  });

  it("shows a change to days that closed before it, and not to later ones", () => {
    recordHoursChange(db, { template: RATES.name, symbol: null, changedAt: T, before: "old", after: "new" });
    expect(hoursChangeNotice(db, "ZN", RATES, T - 86_400)?.changes).toEqual([
      { at: "2026-11-19 18:00:00 America/Chicago", before: "old", after: "new" },
    ]);
    expect(hoursChangeNotice(db, "ZN", RATES, T)).toBeUndefined();
    expect(hoursChangeNotice(db, "ZN", RATES, T + 86_400)).toBeUndefined();
  });

  it("keeps a change made to one symbol away from the others on its template", () => {
    recordHoursChange(db, { template: RATES.name, symbol: "ZB", changedAt: T, before: "old", after: "new" });
    expect(hoursChangeNotice(db, "ZB", RATES, 0)?.changes).toHaveLength(1);
    expect(hoursChangeNotice(db, "ZN", RATES, 0)).toBeUndefined();
    expect(hoursChangeNotice(db, "ZB", { ...RATES, name: "nt8:Other" }, 0)?.changes).toHaveLength(1);
  });

  it("lists the newest three", () => {
    for (let i = 0; i < 5; i++) {
      recordHoursChange(db, { template: RATES.name, symbol: null, changedAt: T + i, before: `b${i}`, after: `a${i}` });
    }
    expect(hoursChangeNotice(db, "ZN", RATES, 0)?.changes.map((c) => c.after)).toEqual(["a4", "a3", "a2"]);
  });
});
