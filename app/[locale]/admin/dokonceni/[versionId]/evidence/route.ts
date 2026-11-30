import { getSession } from "@/lib/auth/session";
import { isStaffWithMfa } from "@/lib/authz";
import { storage } from "@/lib/providers/storage";
import { completionEvidence } from "@/lib/services/handover";

// The completion evidence of a sale (D03), for support's check only: an opaque file name, never cached.
export async function GET(_request: Request, ctx: RouteContext<"/[locale]/admin/dokonceni/[versionId]/evidence">) {
  const session = await getSession();
  if (!session) return Response.json({ error: "unauthorized" }, { status: 401 });
  if (!isStaffWithMfa(session.user)) return Response.json({ error: "forbidden" }, { status: 403 });

  const { versionId } = await ctx.params;
  const evidence = await completionEvidence(versionId);
  if (!evidence) return Response.json({ error: "not found" }, { status: 404 });

  const { content, contentType } = await storage.get(evidence.objectKey);
  return new Response(new Uint8Array(content), {
    headers: {
      "Content-Type": contentType,
      "Content-Disposition": `inline; filename="dokument-${versionId}.${evidence.objectKey.split(".").pop()}"`,
      "Cache-Control": "private, no-store",
    },
  });
}
