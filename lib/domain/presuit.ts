// § 142a OSŘ (spec §11): a lawsuit may be filed no earlier than 7 days after the pre-suit demand was
// sent. Counted from the Europe/Prague calendar day of the dispatch; YYYY-MM-DD.
const PRAGUE_DAY = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Prague" });

// The Europe/Prague calendar day of an instant, YYYY-MM-DD (also dates dispatches in the evidence list).
export const pragueDay = (at: Date): string => PRAGUE_DAY.format(at);

export function earliestFilingDate(sentAt: Date): string {
  const day = new Date(`${pragueDay(sentAt)}T00:00:00Z`);
  day.setUTCDate(day.getUTCDate() + 7);
  return day.toISOString().slice(0, 10);
}
