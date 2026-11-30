import { cookies } from "next/headers";
import { env } from "@/lib/env";
import { DEBTOR_GRANT_COOKIE, debtorDocumentFile } from "@/lib/services/debtor";

// A document sent to the debtor, after the e-mail code (B10). Any refusal is a plain 404.
export async function GET(_req: Request, { params }: { params: Promise<{ locale: string; token: string; id: string }> }) {
  const { token, id } = await params;
  const r = await debtorDocumentFile(token, (await cookies()).get(DEBTOR_GRANT_COOKIE)?.value, id, env.APP_ENV);
  if (!r.ok) return new Response("Not found", { status: 404 });
  return new Response(new Uint8Array(r.content), {
    headers: { "Content-Type": r.contentType, "Content-Disposition": `attachment; filename="${r.fileName}"`, "Cache-Control": "private, no-store" },
  });
}
