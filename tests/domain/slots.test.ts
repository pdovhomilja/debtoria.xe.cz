import { describe, expect, it } from "vitest";
import { slotPeriod } from "@/lib/domain/slots";

// O3: a slot belongs to the calendar month in Europe/Prague, not UTC.
describe("slotPeriod", () => {
  it.each([
    ["2026-11-15T12:00:00Z", "2026-11"],
    ["2026-11-30T22:59:59Z", "2026-11"], // 23:59:59 CET
    ["2026-11-30T23:00:00Z", "2026-12"], // midnight CET, still November in UTC
    ["2026-06-30T22:00:00Z", "2026-07"], // midnight CEST
    ["2026-12-31T23:30:00Z", "2027-01"],
  ])("%s → %s", (iso, period) => {
    expect(slotPeriod(new Date(iso))).toBe(period);
  });
});
