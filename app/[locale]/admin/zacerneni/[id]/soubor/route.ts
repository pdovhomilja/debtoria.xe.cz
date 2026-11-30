import { getSession } from "@/lib/auth/session";
import { env } from "@/lib/env";
import { storage } from "@/lib/providers/storage";
import { redactionFile } from "@/lib/services/redaction";

// The flattened copy awaiting review, for support's decision only. Audited, never cached.
export async function GET(_request: Request, ctx: RouteContext<"/[locale]/admin/zacerneni/[id]/soubor">) {
  const session = await getSession();
  if (!session) return Response.json({ error: "unauthorized" }, { status: 401 });
  const { id } = await ctx.params;
  const file = await redactionFile(session.user.id, id, env.APP_ENV);
  if (!file) return Response.json({ error: "not found" }, { status: 404 });
  const { content } = await storage.get(file.objectKey);
  return new Response(new Uint8Array(content), {
    headers: {
      "Content-Type": "application/pdf",
      "Content-Disposition": `inline; filename="dokument-${file.documentVersionId}.pdf"`,
      "Cache-Control": "private, no-store",
    },
  });
}
