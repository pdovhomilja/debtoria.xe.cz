// The acceptance protocol (E05, spec §1.1): runs `test:int`, maps every describe("T<nn> …") to PASS/FAIL and
// writes docs/acceptance/<date>-protocol.md with the app version (git SHA), environment, date, tester and,
// per T, the test files and case names. Fails if any of T01–T36 is missing, failing or skipped.
//
// Run (throwaway Postgres, a database whose name contains "test", as for test:int):
//   DATABASE_URL=… ACCEPTANCE_TESTER="Name" tsx scripts/acceptance-protocol.ts
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

export type VitestReport = {
  success: boolean;
  testResults: { name: string; status: string; message: string; assertionResults: { ancestorTitles: string[]; title: string; status: string }[] }[];
};
type Meta = { sha: string; environment: string; date: string; tester: string; root: string; vitestExit: number | null };
type Verdict = "PASS" | "FAIL" | "SKIPPED" | "MISSING";

const T_COUNT = 36;
const T_BLOCK = /^T(\d{2})\b/;

export function buildProtocol(report: VitestReport, meta: Meta): { ok: boolean; problems: string[]; markdown: string } {
  const rel = (file: string) => path.relative(meta.root, file);
  const blocks = new Map<string, { files: Set<string>; cases: string[]; statuses: string[] }>();
  const problems: string[] = [];
  if (meta.vitestExit !== 0) problems.push(`test:int exited with ${meta.vitestExit}`);
  if (!report.success) problems.push("test:int reported success: false");
  for (const file of report.testResults) {
    if (file.status === "failed") problems.push(`${rel(file.name)} failed: ${file.message}`);
    for (const a of file.assertionResults) {
      const nn = T_BLOCK.exec(a.ancestorTitles[0] ?? "")?.[1];
      if (!nn) continue;
      const b = blocks.get(nn) ?? { files: new Set(), cases: [], statuses: [] };
      b.files.add(rel(file.name));
      b.cases.push(`${[...a.ancestorTitles, a.title].join(" › ")} (${a.status})`);
      b.statuses.push(a.status);
      blocks.set(nn, b);
    }
  }

  const rows: { nn: string; verdict: Verdict }[] = [];
  for (let n = 1; n <= T_COUNT; n++) {
    const nn = String(n).padStart(2, "0");
    const s = blocks.get(nn)?.statuses ?? [];
    const verdict: Verdict = s.length === 0 ? "MISSING" : s.includes("failed") ? "FAIL" : s.every((x) => x === "passed") ? "PASS" : "SKIPPED";
    rows.push({ nn, verdict });
  }
  const tProblems = rows.filter((r) => r.verdict !== "PASS").map((r) => `T${r.nn} ${r.verdict}`);
  const all = [...tProblems, ...problems];
  const ok = all.length === 0;

  const md = [
    `# Akceptační protokol Debtoria v1 – ${meta.date}`,
    "",
    "| | |",
    "|---|---|",
    `| Verze aplikace (git SHA) | ${meta.sha} |`,
    `| Prostředí | ${meta.environment} |`,
    `| Datum | ${meta.date} |`,
    `| Tester | ${meta.tester} |`,
    `| Výsledek | ${ok ? "PASS: T01–T36 prošly" : `FAIL: ${all.join("; ")}`} |`,
    "",
    "Generováno skriptem `scripts/acceptance-protocol.ts` z běhu `pnpm test:int` (integrační testy proti skutečnému Postgres). Každý test `describe(\"T<nn> …\")` je jeden důkaz; T je PASS, jen když prošly všechny jeho případy, přeskočený případ není splnění.",
    "",
    "## Přehled",
    "",
    "| Test | Výsledek | Soubory | Případů |",
    "|---|---|---|---|",
    ...rows.map(({ nn, verdict }) => {
      const b = blocks.get(nn);
      return `| T${nn} | ${verdict} | ${b ? [...b.files].map((f) => `\`${f}\``).join(", ") : "–"} | ${b?.cases.length ?? 0} |`;
    }),
    "",
    "## Důkazy po testech",
    "",
    ...rows.flatMap(({ nn, verdict }) => {
      const b = blocks.get(nn);
      return [`### T${nn} – ${verdict}`, "", ...(b ? [...b.files].map((f) => `Soubor: \`${f}\``) : ["Žádný test."]), "", ...(b?.cases.map((c) => `- ${c}`) ?? []), ""];
    }),
    ...(problems.length ? ["## Chyby běhu test:int", "", ...problems.map((p) => `- ${p}`), ""] : []),
  ].join("\n");
  return { ok, problems: all, markdown: md };
}

function main() {
  const root = path.resolve(__dirname, "..");
  const url = process.env.DATABASE_URL;
  if (!url || !new URL(url).pathname.includes("test")) throw new Error("the protocol runs test:int: DATABASE_URL must name a throwaway database containing 'test'");
  const out = path.join(mkdtempSync(path.join(tmpdir(), "acceptance-")), "report.json");
  const run = spawnSync("pnpm", ["test:int", "--reporter=default", "--reporter=json", `--outputFile=${out}`], { cwd: root, stdio: "inherit" });
  const report = JSON.parse(readFileSync(out, "utf8")) as VitestReport;

  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
  const dirty = git("status", "--porcelain") ? " (pracovní kopie se změnami)" : "";
  const db = new URL(url);
  const date = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Prague" }).format(new Date());
  const meta = {
    sha: `${git("rev-parse", "HEAD")}${dirty}`,
    environment: `sandbox (APP_ENV=sandbox, poskytovatelé v sandboxu) · Postgres ${db.host}${db.pathname} · Node ${process.version}`,
    date,
    tester: process.env.ACCEPTANCE_TESTER || git("config", "user.name"),
    root,
    vitestExit: run.status,
  };
  const p = buildProtocol(report, meta);
  mkdirSync(path.join(root, "docs/acceptance"), { recursive: true });
  const file = path.join(root, "docs/acceptance", `${date}-protocol.md`);
  writeFileSync(file, p.markdown);
  console.log(`${path.relative(root, file)}: ${p.ok ? "PASS T01–T36" : `FAIL ${p.problems.join("; ")}`}`);
  if (!p.ok) process.exit(1);
}

if (process.argv[1]?.endsWith("acceptance-protocol.ts")) main();
