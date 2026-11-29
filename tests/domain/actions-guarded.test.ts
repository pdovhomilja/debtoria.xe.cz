import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

// Spec §15: every server action in the panel calls guard(). A plain text check per exported
// function body: an action that never says `guard(` fails the build.
const PANEL = path.resolve(__dirname, "../../app/[locale]/(panel)");

function unguardedExports(source: string): string[] {
  const file = ts.createSourceFile("actions.ts", source, ts.ScriptTarget.Latest, true);
  const out: string[] = [];
  const exported = (n: ts.Node) =>
    ts.canHaveModifiers(n) && (ts.getModifiers(n) ?? []).some((m) => m.kind === ts.SyntaxKind.ExportKeyword);

  for (const stmt of file.statements) {
    if (!exported(stmt)) continue;
    if (ts.isFunctionDeclaration(stmt)) {
      if (!stmt.body?.getText().includes("guard(")) out.push(stmt.name?.text ?? "default");
    } else if (ts.isVariableStatement(stmt)) {
      for (const d of stmt.declarationList.declarations) {
        const init = d.initializer;
        if (init && (ts.isArrowFunction(init) || ts.isFunctionExpression(init)) && !init.body.getText().includes("guard(")) {
          out.push(d.name.getText());
        }
      }
    }
  }
  return out;
}

function actionFiles(dir: string): string[] {
  return readdirSync(dir, { recursive: true, encoding: "utf8" })
    .filter((f) => path.basename(f) === "actions.ts")
    .map((f) => path.join(dir, f));
}

describe("every panel server action calls guard()", () => {
  it("flags an exported action without guard( and passes a guarded one", () => {
    const src = `"use server";
      export async function sell(caseId: string) { return db.case.update({ where: { id: caseId }, data: {} }); }
      export const order = async () => { return 1; };
      export async function approve(caseId: string) { const g = await guard(uid, "deal.approve", { kind: "case", caseId }); return g; }
      async function helper() { return 2; }`;
    expect(unguardedExports(src)).toEqual(["sell", "order"]);
  });

  it("finds no unguarded action in app/[locale]/(panel)/**/actions.ts", () => {
    const offenders = actionFiles(PANEL).flatMap((file) =>
      unguardedExports(readFileSync(file, "utf8")).map((name) => `${path.relative(PANEL, file)}: ${name}`),
    );
    expect(offenders).toEqual([]);
  });
});
