import { getSession } from "@/lib/auth/session";
import { env } from "@/lib/env";
import { storage } from "@/lib/providers/storage";
import { openAttachment } from "@/lib/services/channels";

// The file of a delivered channel message. Anything the firm may not see is 404 (T11).
export async function GET(_request: Request, ctx: RouteContext<"/[locale]/panel/kanal/[id]/priloha/[messageId]">) {
  const { messageId } = await ctx.params;
  const session = await getSession();
  const orgId = session?.membership?.organizationId ?? "";
  const result = await openAttachment(session?.user.id ?? null, orgId, messageId, env.APP_ENV);
  if (!result.ok) return Response.json({ error: result.code === "UNAUTHENTICATED" ? "UNAUTHENTICATED" : "NOT_FOUND" }, { status: result.code === "UNAUTHENTICATED" ? 401 : 404 });
  const file = await storage.get(result.objectKey);
  return new Response(new Uint8Array(file.content), {
    status: 200,
    headers: {
      "Content-Type": file.contentType,
      "Content-Disposition": `attachment; filename="dokument-${result.documentVersionId}.${result.objectKey.split(".").pop()}"`,
      "Cache-Control": "private, no-store",
    },
  });
}
