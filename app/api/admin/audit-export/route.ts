import { getSession } from "@/lib/auth/session";
import { env } from "@/lib/env";
import { auditExportCsv, exportCaseAudit } from "@/lib/services/audit-export";

// Audit export of one case's chain for an authorised controller (A20): support only, with a reason,
// audited. ?caseId=…&reason=…[&format=csv]. IDs and hashes only.
export async function GET(request: Request) {
  const session = await getSession();
  if (!session) return Response.json({ error: "UNAUTHENTICATED" }, { status: 401 });
  const sp = new URL(request.url).searchParams;
  const caseId = sp.get("caseId") ?? "";
  if (!caseId) return Response.json({ error: "CASE_REQUIRED" }, { status: 400 });

  const result = await exportCaseAudit(session.user.id, caseId, sp.get("reason") ?? "", env.APP_ENV);
  if (!result.ok) {
    const status = { FORBIDDEN: 403, REASON_REQUIRED: 400, NOT_FOUND: 404 }[result.code];
    return Response.json({ error: result.code }, { status });
  }

  const csv = sp.get("format") === "csv";
  return new Response(csv ? auditExportCsv(result.rows) : JSON.stringify({ caseId, rows: result.rows }, null, 2), {
    status: 200,
    headers: {
      "Content-Type": csv ? "text/csv; charset=utf-8" : "application/json",
      "Content-Disposition": `attachment; filename="audit-${caseId}.${csv ? "csv" : "json"}"`,
      "Cache-Control": "private, no-store",
    },
  });
}
