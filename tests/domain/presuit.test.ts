import { describe, expect, it } from "vitest";
import { earliestFilingDate } from "@/lib/domain/presuit";

// § 142a OSŘ: the pre-suit demand goes out at least 7 days before the lawsuit (spec §11).
describe("earliestFilingDate", () => {
  it("is the Prague calendar day of the dispatch + 7 days", () => {
    expect(earliestFilingDate(new Date("2026-11-30T10:00:00Z"))).toBe("2026-12-07");
  });

  it("counts from the Prague day: 23:30 UTC on 30 Nov is already 1 Dec in Prague", () => {
    expect(earliestFilingDate(new Date("2026-11-30T23:30:00Z"))).toBe("2026-12-08");
  });

  it("crosses a month and the DST change without drifting", () => {
    expect(earliestFilingDate(new Date("2026-10-22T12:00:00Z"))).toBe("2026-10-29");
  });
});
