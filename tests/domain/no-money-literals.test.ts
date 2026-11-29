import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

// v1 spec §3.1: prices, fees and limits live in Config, never in domain or service code.
// Flags any "Kč" and any 2+ digit number assigned to, compared with or defaulting a
// fee/price/cost/charge name.
const KC = /Kč/;
const FEE_NUMBER = /(fee|price|cost|charge)\w*["']?\s*(:|=|\?\?|\|\||[<>]=?)\s*-?\d[\d_]*\d/i;

function findMoneyLiterals(source: string): string[] {
  return source
    .split("\n")
    .filter((line) => !line.trim().startsWith("//"))
    .filter((line) => KC.test(line) || FEE_NUMBER.test(line));
}

function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    return e.isDirectory() ? files(p) : /\.tsx?$/.test(e.name) ? [p] : [];
  });
}

describe("no money literal in lib/domain and lib/services", () => {
  it("flags a planted fee", () => {
    expect(findMoneyLiterals("const fee = 1000;")).toHaveLength(1);
    expect(findMoneyLiterals("  return { transactionFee: 1_000 };")).toHaveLength(1);
    expect(findMoneyLiterals('const label = "1 000 Kč";')).toHaveLength(1);
    expect(findMoneyLiterals("const days = 365;\nconst fee = config.fee;")).toEqual([]);
  });

  it("finds none in the code", () => {
    const root = path.resolve(__dirname, "../..");
    const hits = ["lib/domain", "lib/services"]
      .flatMap((d) => files(path.join(root, d)))
      .flatMap((f) => findMoneyLiterals(readFileSync(f, "utf8")).map((l) => `${path.relative(root, f)}: ${l.trim()}`));
    expect(hits).toEqual([]);
  });
});
