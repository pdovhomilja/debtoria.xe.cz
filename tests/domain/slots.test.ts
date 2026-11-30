import { describe, expect, it } from "vitest";
import { activationVerdict, effectiveStatus, slotPeriod } from "@/lib/domain/slots";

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

// Spec §6: TRIALING → ACTIVE → PAST_DUE → (grace days) READ_ONLY. Unpaid = the paid (or trial) period has ended.
describe("effectiveStatus", () => {
  const now = new Date("2026-11-20T12:00:00Z");
  const day = 86_400_000;
  const sub = (status: "TRIALING" | "ACTIVE" | "PAST_DUE" | "READ_ONLY" | "CANCELED", endsInDays: number) => ({
    status,
    currentPeriodEnd: new Date(now.getTime() + endsInDays * day),
  });

  it.each([
    ["no subscription", null, "FREE"],
    ["trial running", sub("TRIALING", 3), "TRIALING"],
    ["paid period running", sub("ACTIVE", 10), "ACTIVE"],
    ["trial ended 2 days ago, grace 7", sub("TRIALING", -2), "PAST_DUE"],
    ["period ended 6 days ago, grace 7", sub("ACTIVE", -6), "PAST_DUE"],
    ["period ended 8 days ago, grace 7", sub("ACTIVE", -8), "READ_ONLY"],
    ["provider said past due, period still running", sub("PAST_DUE", 5), "PAST_DUE"],
    ["stored READ_ONLY stays read-only", sub("READ_ONLY", 30), "READ_ONLY"],
    ["canceled firm is back on FREE", sub("CANCELED", -100), "FREE"],
  ] as const)("%s → %s", (_, s, expected) => {
    expect(effectiveStatus(s, 7, now)).toBe(expected);
  });

  it("grace 0: the day after the period ends is read-only", () => {
    expect(effectiveStatus(sub("ACTIVE", -0.01), 0, now)).toBe("READ_ONLY");
  });
});

describe("activationVerdict", () => {
  it.each([
    [{ status: "FREE", limit: 1, used: 0 }, { ok: true }],
    [{ status: "FREE", limit: 1, used: 1 }, { ok: false, code: "CASE_LIMIT_REACHED" }],
    [{ status: "ACTIVE", limit: 5, used: 4 }, { ok: true }],
    [{ status: "PAST_DUE", limit: 5, used: 0 }, { ok: true }], // still inside the grace period
    [{ status: "READ_ONLY", limit: 5, used: 0 }, { ok: false, code: "READ_ONLY" }],
    [{ status: "ACTIVE", limit: null, used: 500 }, { ok: true }], // ENTERPRISE: no limit
  ] as const)("%j → %j", (input, expected) => {
    expect(activationVerdict(input)).toEqual(expected);
  });
});
