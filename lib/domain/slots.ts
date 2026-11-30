// The calendar month a case slot belongs to: YYYY-MM in Europe/Prague, also for annual plans (O3).
const PRAGUE_MONTH = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Prague", year: "numeric", month: "2-digit" });

export function slotPeriod(at: Date): string {
  return PRAGUE_MONTH.format(at);
}
