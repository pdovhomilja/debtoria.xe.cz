import { getSession } from "@/lib/auth/session";
import { env } from "@/lib/env";
import { storage } from "@/lib/providers/storage";
import { moderationAttachment } from "@/lib/services/channels";

// The file of a pending channel message, for support's decision only. Audited, never cached.
export async function GET(_request: Request, ctx: RouteContext<"/[locale]/admin/moderace/[id]/priloha">) {
  const session = await getSession();
  if (!session) return Response.json({ error: "unauthorized" }, { status: 401 });
  const { id } = await ctx.params;
  const file = await moderationAttachment(session.user.id, id, env.APP_ENV);
  if (!file) return Response.json({ error: "not found" }, { status: 404 });
  const { content, contentType } = await storage.get(file.objectKey);
  return new Response(new Uint8Array(content), {
    headers: {
      "Content-Type": contentType,
      "Content-Disposition": `inline; filename="dokument-${file.documentVersionId}.${file.objectKey.split(".").pop()}"`,
      "Cache-Control": "private, no-store",
    },
  });
}
