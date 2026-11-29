import { getSession } from "@/lib/auth/session";
import { readCaseMessages } from "@/lib/services/case-read";
import { refusal } from "../status";

export async function GET(_request: Request, ctx: RouteContext<"/api/panel/cases/[id]/messages">) {
  const { id } = await ctx.params;
  const session = await getSession();
  const result = await readCaseMessages(session?.user.id ?? null, id);
  return result.ok ? Response.json(result.value) : refusal(result);
}
