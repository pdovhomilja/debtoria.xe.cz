import { getSession } from "@/lib/auth/session";
import { env } from "@/lib/env";
import { exportChannels } from "@/lib/services/channels";

// The firm's own channels as JSON (A12): only what the firm may see there. Logged.
export async function GET() {
  const session = await getSession();
  const result = await exportChannels(session?.user.id ?? null, session?.membership?.organizationId ?? "", env.APP_ENV);
  if (!result.ok) return Response.json({ error: result.code }, { status: result.code === "UNAUTHENTICATED" ? 401 : 403 });
  return new Response(JSON.stringify(result.channels, null, 2), {
    status: 200,
    headers: { "Content-Type": "application/json", "Content-Disposition": 'attachment; filename="kanaly.json"', "Cache-Control": "private, no-store" },
  });
}
