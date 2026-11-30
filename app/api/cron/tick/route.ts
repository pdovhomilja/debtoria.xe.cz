import { timingSafeEqual } from "node:crypto";
import { env } from "@/lib/env";
import { runDueJobs } from "@/lib/services/jobs";

// The scheduler's clock (B11): a Coolify scheduled task POSTs here every 5 minutes with the
// x-cron-secret header. Without CRON_SECRET configured nothing runs.
export async function POST(request: Request) {
  if (!env.CRON_SECRET) return Response.json({ error: "CRON_DISABLED" }, { status: 503 });
  const given = Buffer.from(request.headers.get("x-cron-secret") ?? "");
  const secret = Buffer.from(env.CRON_SECRET);
  if (given.length !== secret.length || !timingSafeEqual(given, secret)) return Response.json({ error: "UNAUTHORIZED" }, { status: 401 });
  return Response.json(await runDueJobs(env.APP_ENV));
}
