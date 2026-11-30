import { db } from "@/lib/db";
import { getSession } from "@/lib/auth/session";
import { env } from "@/lib/env";
import { storage } from "@/lib/providers/storage";
import { supportFileRead } from "@/lib/services/support-access";
import { agencyWorkspaceAdmits } from "@/lib/services/agency-workspace";

export async function GET(_request: Request, ctx: RouteContext<"/api/files/[...key]">) {
  const session = await getSession();
  if (!session) return Response.json({ error: "unauthorized" }, { status: 401 });

  const { key: segments } = await ctx.params;
  const key = segments.join("/");

  const authorized = await isAuthorized(session, key);
  if (!authorized) return Response.json({ error: "forbidden" }, { status: 403 });

  try {
    const { content, contentType } = await storage.get(key);
    const filename = segments[segments.length - 1];
    return new Response(new Uint8Array(content), {
      status: 200,
      headers: {
        "Content-Type": contentType,
        "Content-Disposition": `inline; filename="${filename}"`,
      },
    });
  } catch (err) {
    const code = (err as { code?: string })?.code;
    if (code === "NoSuchKey" || code === "NotFound") {
      return Response.json({ error: "not found" }, { status: 404 });
    }
    throw err;
  }
}

async function isAuthorized(
  session: NonNullable<Awaited<ReturnType<typeof getSession>>>,
  key: string,
): Promise<boolean> {
  const { user, membership } = session;

  // No blanket ADMIN/SUPPORT read (A08): support reads a case's files only by break-glass, below.
  if (key.startsWith("org/")) {
    const orgId = key.split("/")[1];
    return !!orgId && membership?.organizationId === orgId;
  }

  if (!key.startsWith("case/")) return false;

  const caseId = key.split("/")[1];
  if (!caseId) return false;

  const caseRecord = await db.case.findUnique({ where: { id: caseId } });
  if (!caseRecord) return false;

  if (membership && membership.organizationId === caseRecord.ownerOrgId) return true;

  // Rights, never Award (spec §5). A deal-handed case shows the agency only its package through
  // /api/doc, so the raw case files here open to an agency on legacy cases only.
  if (user.role === "AGENCY_MEMBER" && membership?.organization.agency && caseRecord.origin === "LEGACY") {
    if (await agencyWorkspaceAdmits(user.id, caseId)) return true;
  }

  return supportFileRead(user.id, caseId, key, env.APP_ENV);
}
