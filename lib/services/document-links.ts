import { randomBytes } from "node:crypto";
import QRCode from "qrcode";
import type { Prisma } from "@prisma/client";
import { db } from "@/lib/db";
import { env } from "@/lib/env";
import { sha256hex } from "@/lib/ids";
import { guard } from "@/lib/services/guard";
import { agencyWorkspaceAdmits } from "@/lib/services/agency-workspace";

// A new random token (256 bits) for a document version; only its sha256 is stored, so the token
// exists only in the QR of the document rendered with it.
export async function issueDocumentLink(tx: Prisma.TransactionClient, documentVersionId: string): Promise<string> {
  const token = randomBytes(32).toString("base64url");
  await tx.documentLink.create({ data: { documentVersionId, tokenHash: sha256hex(token) } });
  return token;
}

// The QR holds the URL with the token and nothing else.
export function documentQrSvg(token: string): Promise<string> {
  return QRCode.toString(`${env.APP_URL}/q/${token}`, { type: "svg", margin: 1 });
}

export type LinkResolution =
  | { kind: "login" }
  | { kind: "card"; caseId: string }
  | { kind: "work"; caseId: string }
  | { kind: "denied" }
  | { kind: "superseded" }
  | { kind: "debtor" };

// A version that went out to the debtor (accepted by the e-mail provider): its QR opens the debtor page.
export const SENT_TO_DEBTOR = { dispatches: { some: { status: { in: ["ACCEPTED", "DELIVERED"] } } } } satisfies Prisma.DocumentVersionWhereInput;

// Where /q/<token> sends this reader. It only reads: it never approves, pays or grants anything.
// Anonymous readers learn nothing, not even whether the token exists, unless the document was sent to
// the debtor: then they get the debtor page, which shows only what the letter shows (O13).
export async function resolveDocumentLink(userId: string | null, token: string): Promise<LinkResolution> {
  const link = await db.documentLink.findUnique({
    where: { tokenHash: sha256hex(token) },
    select: { revokedAt: true, documentVersion: { select: { caseId: true, supersededAt: true, _count: { select: { dispatches: { where: SENT_TO_DEBTOR.dispatches.some } } } } } },
  });
  const toDebtor = !!link && link.documentVersion._count.dispatches > 0;
  if (!userId && !toDebtor) return { kind: "login" };
  if (!link) return { kind: "denied" };
  if (link.revokedAt || link.documentVersion.supersededAt) return { kind: "superseded" };

  const { caseId } = link.documentVersion;
  if (userId && (await guard(userId, "case.read", { kind: "case", caseId })).ok) return { kind: "card", caseId };
  if (userId) {
    // A counterparty goes to its work screen only if it holds a live right and that screen admits it.
    // Only AGENCY_MANDATE has a work screen so far; attorney (B14) and archive (D05) rights get denied.
    const right = await db.caseRight.findFirst({
      where: { caseId, case: { deletedAt: null }, kind: "AGENCY_MANDATE", revokedAt: null, org: { memberships: { some: { userId } } } },
      select: { id: true },
    });
    if (right && (await agencyWorkspaceAdmits(userId, caseId))) return { kind: "work", caseId };
  }
  return toDebtor ? { kind: "debtor" } : { kind: "denied" };
}
