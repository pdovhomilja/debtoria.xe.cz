import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { Dict } from "@/lib/i18n/t";
import { auditActionLabel } from "@/lib/i18n/labels";
import cs from "@/lib/i18n/dictionaries/cs.json";
import en from "@/lib/i18n/dictionaries/en.json";

// U08: every audit action and entity the code writes has a Czech and an English label, so the admin
// audit log never shows a raw code. A plain text scan of the sources: a new `action: "x.y"` without a
// label fails here.
const ROOT = path.resolve(__dirname, "../..");
function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = path.join(dir, name);
    if (statSync(p).isDirectory()) return name === "i18n" ? [] : sources(p);
    return /\.tsx?$/.test(name) ? [p] : [];
  });
}
const code = [...sources(path.join(ROOT, "lib")), ...sources(path.join(ROOT, "app"))].map((f) => readFileSync(f, "utf8")).join("\n");
const lines = code.split("\n");

// Literal codes on `action:` lines (also ternaries and object maps), plus the codes built at runtime.
const BUILT = [
  "offer.publishSell", "offer.publishCollect", // offers.ts: `offer.publish${type}`
  "caseRight.grant", "caseRight.revoke", // handover.ts: log(...)
  "channel.moderate.APPROVED", "channel.moderate.REJECTED", "document.redaction.APPROVED", "document.redaction.REJECTED",
  ...["reminder", "presuit"].flatMap((k) => ["queued", "sent", "failed"].map((s) => `${k}.${s}`)), // dispatch.ts
];
const actions = [...new Set([...lines.filter((l) => /\baction: /.test(l)).flatMap((l) => [...l.matchAll(/"([a-z][a-zA-Z]*(?:\.[a-zA-Z_]+)+)"/g)].map((m) => m[1])), ...BUILT])];
// Policy actions: a refused binding action is audited as "<action>.refused" (guardAudited).
const policy = [...readFileSync(path.join(ROOT, "lib/domain/policy.ts"), "utf8").matchAll(/^\s+\| "([a-z.A-Z]+)"/gm)].map((m) => m[1]);
const entities = [...new Set([...code.matchAll(/entityType: "([A-Z][a-z][A-Za-z]*)"/g), ...code.matchAll(/(?:case|org|document|channel): "([A-Z][a-z][A-Za-z]*)"/g)].map((m) => m[1]))];

const audit = (dict: unknown) => (dict as { admin: { audit: Record<string, Dict> } }).admin.audit;

describe("audit labels (U08)", () => {
  it("finds the codes it checks", () => {
    expect(actions.length).toBeGreaterThan(100);
    expect(policy).toContain("deal.approve");
    expect(entities).toEqual(expect.arrayContaining(["Case", "DocumentVersion", "Organization"]));
  });

  it.each([["cs", cs], ["en", en]])("%s: every action, refused attempt and entity has a label", (_, dict) => {
    const a = audit(dict);
    expect(actions.filter((x) => typeof a.actions[x] !== "string")).toEqual([]);
    expect(policy.filter((x) => typeof a.attempts[x] !== "string")).toEqual([]);
    expect(entities.filter((x) => typeof a.entities[x] !== "string")).toEqual([]);
  });

  it("auditActionLabel: a known code, a refused attempt, an unknown code as it is", () => {
    expect(auditActionLabel(cs as Dict, "cs", "document.generated")).toBe("Dokument vygenerován");
    expect(auditActionLabel(cs as Dict, "cs", "deal.approve.refused")).toBe("Odmítnuto: schválit dohodu");
    expect(auditActionLabel(en as Dict, "en", "deal.approve.refused")).toBe("Refused: approve the deal");
    expect(auditActionLabel(cs as Dict, "cs", "brand.new")).toBe("brand.new");
  });
});
