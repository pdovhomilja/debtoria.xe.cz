import { describe, expect, it } from "vitest";
import { buildProtocol, type VitestReport } from "@/scripts/acceptance-protocol";

// The protocol (E05) maps every describe("T<nn> …") of a vitest JSON report to PASS/FAIL.
const meta = { sha: "abc1234", environment: "sandbox · Postgres localhost:5432/debtoria_test", date: "2026-12-01", tester: "Chopper", root: "/repo", vitestExit: 0 };
const t = (nn: number, status = "passed", title = "it works", describeTitle = `T${String(nn).padStart(2, "0")} something`) => ({ ancestorTitles: [describeTitle], title, status });
const report = (assertions: ReturnType<typeof t>[], file = "/repo/tests/int/T01-x.test.ts", fileStatus = "passed"): VitestReport => ({
  success: fileStatus === "passed",
  testResults: [{ name: file, status: fileStatus, message: "", assertionResults: assertions }],
});
const all = (over: Partial<Record<number, string>> = {}) => Array.from({ length: 36 }, (_, i) => t(i + 1, over[i + 1] ?? "passed"));

describe("acceptance protocol", () => {
  it("36 passing T-blocks → ok, every T PASS with its file and case names, and the header names version, environment, date, tester", () => {
    const p = buildProtocol(report(all()), meta);
    expect(p.ok).toBe(true);
    expect(p.problems).toEqual([]);
    expect(p.markdown).toContain("abc1234");
    expect(p.markdown).toContain("sandbox · Postgres localhost:5432/debtoria_test");
    expect(p.markdown).toContain("2026-12-01");
    expect(p.markdown).toContain("Chopper");
    for (let n = 1; n <= 36; n++) expect(p.markdown).toMatch(new RegExp(`\\| T${String(n).padStart(2, "0")} \\| PASS \\|`));
    expect(p.markdown).toContain("tests/int/T01-x.test.ts");
    expect(p.markdown).not.toContain("/repo/");
    expect(p.markdown).toContain("T01 something › it works");
  });

  it("one failing case fails its T and the protocol", () => {
    const p = buildProtocol(report(all({ 7: "failed" })), meta);
    expect(p.ok).toBe(false);
    expect(p.markdown).toMatch(/\| T07 \| FAIL \|/);
    expect(p.problems).toEqual(["T07 FAIL"]);
  });

  it("a skipped or todo case is not a pass: SKIPPED, protocol fails", () => {
    for (const status of ["skipped", "pending", "todo"]) {
      const p = buildProtocol(report(all({ 12: status })), meta);
      expect(p.ok).toBe(false);
      expect(p.problems).toEqual(["T12 SKIPPED"]);
    }
  });

  it("fewer than 36 T-blocks → MISSING for each absent T, protocol fails", () => {
    const p = buildProtocol(report(all().filter((a) => !a.ancestorTitles[0].startsWith("T36"))), meta);
    expect(p.ok).toBe(false);
    expect(p.problems).toEqual(["T36 MISSING"]);
    expect(p.markdown).toMatch(/\| T36 \| MISSING \|/);
  });

  it("several describes of one T in several files fold into one row; non-T describes are ignored", () => {
    const r: VitestReport = {
      success: true,
      testResults: [
        { name: "/repo/tests/int/T03-a.test.ts", status: "passed", message: "", assertionResults: [...all(), t(3, "passed", "export", "T03 export separation")] },
        { name: "/repo/tests/int/T24-sms.test.ts", status: "passed", message: "", assertionResults: [t(3, "failed", "worker", "T03 worker limits"), t(0, "passed", "x", "Balíčky page")] },
      ],
    };
    const p = buildProtocol(r, meta);
    expect(p.problems).toEqual(["T03 FAIL"]);
    expect(p.markdown).toContain("tests/int/T24-sms.test.ts");
    expect(p.markdown).not.toContain("Balíčky page");
  });

  it("a test file that failed to load fails the protocol even if its T is covered elsewhere", () => {
    const r = report(all());
    r.testResults.push({ name: "/repo/tests/int/broken.test.ts", status: "failed", message: "Cannot find module", assertionResults: [] });
    const p = buildProtocol(r, meta);
    expect(p.ok).toBe(false);
    expect(p.problems).toEqual(["tests/int/broken.test.ts failed: Cannot find module"]);
  });

  it("a failed file with all T cases passing (a failing hook) fails the protocol and names the file", () => {
    const r = report(all(), "/repo/tests/int/T05-x.test.ts", "failed");
    r.testResults[0].message = "afterAll hook failed";
    const p = buildProtocol(r, meta);
    expect(p.ok).toBe(false);
    expect(p.problems).toEqual(["test:int reported success: false", "tests/int/T05-x.test.ts failed: afterAll hook failed"]);
  });

  it("vitest reporting success false (an unhandled error) fails the protocol", () => {
    const p = buildProtocol({ ...report(all()), success: false }, meta);
    expect(p.ok).toBe(false);
    expect(p.problems).toEqual(["test:int reported success: false"]);
  });

  it("a non-zero test:int exit code fails the protocol even if the report looks green", () => {
    const p = buildProtocol(report(all()), { ...meta, vitestExit: 1 });
    expect(p.ok).toBe(false);
    expect(p.problems).toEqual(["test:int exited with 1"]);
    expect(p.markdown).toMatch(/FAIL: test:int exited with 1/);
  });
});
