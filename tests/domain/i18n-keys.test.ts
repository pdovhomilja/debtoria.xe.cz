import { describe, expect, it } from "vitest";
import type { Dict } from "@/lib/i18n/t";
import cs from "@/lib/i18n/dictionaries/cs.json";
import en from "@/lib/i18n/dictionaries/en.json";

function keys(dict: Dict, prefix = ""): string[] {
  return Object.entries(dict).flatMap(([k, v]) =>
    typeof v === "string" ? [prefix + k] : keys(v, `${prefix}${k}.`),
  );
}

describe("i18n keys", () => {
  it("cs.json has every key of en.json", () => {
    const csKeys = new Set(keys(cs as Dict));
    expect(keys(en as Dict).filter((k) => !csKeys.has(k))).toEqual([]);
  });
});
