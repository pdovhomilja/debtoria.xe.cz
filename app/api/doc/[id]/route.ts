import { getSession } from "@/lib/auth/session";
import { env } from "@/lib/env";
import { downloadDocumentVersion } from "@/lib/services/documents";

// Every request is checked again. Any refusal other than "not logged in" is 403, so a probe cannot
// tell another firm's document from a missing one.
export async function GET(_request: Request, ctx: RouteContext<"/api/doc/[id]">) {
  const { id } = await ctx.params;
  const session = await getSession();
  const result = await downloadDocumentVersion(session?.user.id ?? null, id, env.APP_ENV);
  if (!result.ok) {
    const code = result.code === "UNAUTHENTICATED" ? "UNAUTHENTICATED" : "FORBIDDEN";
    return Response.json({ error: code }, { status: code === "UNAUTHENTICATED" ? 401 : 403 });
  }
  return new Response(new Uint8Array(result.content), {
    status: 200,
    headers: {
      "Content-Type": result.contentType,
      "Content-Disposition": `attachment; filename="${result.fileName}"`,
      "Cache-Control": "private, no-store",
    },
  });
}
