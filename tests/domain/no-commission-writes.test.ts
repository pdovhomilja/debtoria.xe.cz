import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

// C04 (v1 spec §1.5): commission on recovered money is retired. CommissionLedger and PricingRule stay
// read-only for the legacy demo data, so no app, service or script code may write them.
// prisma/seed.ts is the legacy demo data itself and is not scanned.
const WRITE = /\b(commissionLedger|pricingRule)\s*\.\s*(create|createMany|createManyAndReturn|update|updateMany|upsert|delete|deleteMany)\b/;

function findWrites(source: string): string[] {
  return source
    .split("\n")
    .filter((line) => !line.trim().startsWith("//"))
    .filter((line) => WRITE.test(line));
}

function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    return e.isDirectory() ? files(p) : /\.tsx?$/.test(e.name) ? [p] : [];
  });
}

describe("no CommissionLedger or PricingRule writes", () => {
  it("flags a planted write", () => {
    expect(findWrites("    db.commissionLedger.create({")).toHaveLength(1);
    expect(findWrites("  await tx.pricingRule.update({ where: { id } });")).toHaveLength(1);
    expect(findWrites("  await db.pricingRule.findMany({});\n  kase.commission ?? null;")).toEqual([]);
  });

  it("finds none in app, lib and scripts", () => {
    const root = path.resolve(__dirname, "../..");
    const hits = ["app", "lib", "scripts"]
      .flatMap((d) => files(path.join(root, d)))
      .flatMap((f) => findWrites(readFileSync(f, "utf8")).map((l) => `${path.relative(root, f)}: ${l.trim()}`));
    expect(hits).toEqual([]);
  });
});
