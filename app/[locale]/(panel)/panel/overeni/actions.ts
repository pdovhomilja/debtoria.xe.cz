"use server";

import { createHash, randomUUID } from "node:crypto";
import { redirect } from "next/navigation";
import { requireCreditorOrg } from "@/lib/authz";
import { env } from "@/lib/env";
import { storage } from "@/lib/providers/storage";
import { guard } from "@/lib/services/guard";
import { submitRepresentation } from "@/lib/services/representation";

const TYPES: Record<string, string> = { "application/pdf": "pdf", "image/png": "png", "image/jpeg": "jpg" };
const MAX_BYTES = 10 * 1024 * 1024;

// The acting person uploads a registry extract or power of attorney (OWNER_ONLY): stored under an
// opaque key, without the original file name, then waits for support's manual check (A06).
export async function submitRepresentationAction(formData: FormData): Promise<void> {
  const { user, org } = await requireCreditorOrg();
  const locale = String(formData.get("locale") ?? "cs");
  const back = (code: string) => redirect(`/${locale}/panel/overeni?rep=${code}`);

  const file = formData.get("evidence");
  if (!(file instanceof File) || file.size === 0 || file.size > MAX_BYTES || !TYPES[file.type]) back("BAD_FILE");
  const evidence = file as File;

  // Checked before the file is stored, so a refused person leaves nothing behind.
  const allowed = await guard(user.id, "representation.submit", { kind: "org", orgId: org.id });
  if (!allowed.ok) back(allowed.code);

  const content = Buffer.from(await evidence.arrayBuffer());
  const objectKey = `representations/${org.id}/${randomUUID()}.${TYPES[evidence.type]}`;
  await storage.put(objectKey, content, evidence.type);
  const result = await submitRepresentation(
    user.id,
    org.id,
    { objectKey, sha256: createHash("sha256").update(content).digest("hex"), mimeType: evidence.type },
    env.APP_ENV,
  );
  back(result.ok ? "SUBMITTED" : result.code);
}
