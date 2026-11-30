export const BUTTON =
  "inline-flex w-fit items-center gap-3 rounded-[32px] bg-accent px-5 py-2 text-[13px] font-medium text-white transition-colors hover:bg-accent-hover";
export const FIELD = "w-full max-w-md border border-ink bg-paper px-3 py-2 text-sm";

const RESULTS = ["ADDED", "CONFIRMED", "UPDATED", "INVALID", "BAD_FILE", "CASE_CLOSED", "NO_ITEMS", "ITEMS_NOT_CONFIRMED", "NOT_DRAFT", "CASE_LIMIT_REACHED", "READ_ONLY", "NO_PLAN"];

// A result code from the query string; anything unknown (a guard refusal) reads as FORBIDDEN.
export function resultKey(v: string | string[] | undefined): string | null {
  if (typeof v !== "string") return null;
  return RESULTS.includes(v) ? v : "FORBIDDEN";
}
