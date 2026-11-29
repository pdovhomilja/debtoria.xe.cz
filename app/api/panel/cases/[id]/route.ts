import { getSession } from "@/lib/auth/session";
import { readCaseCard } from "@/lib/services/case-read";
import { refusal } from "./status";

export async function GET(_request: Request, ctx: RouteContext<"/api/panel/cases/[id]">) {
  const { id } = await ctx.params;
  const session = await getSession();
  const result = await readCaseCard(session?.user.id ?? null, id);
  return result.ok ? Response.json(result.value) : refusal(result);
}
