import { Prisma } from "@prisma/client";
import { db } from "@/lib/db";

// What an audit row is about, as a person names it (U12): the case number, the document, the user's
// e-mail or the firm's name, never a cuid. Rows whose entity has no such name fall back to the caseId in
// their metadata; anything else has no reference.
export type AuditReference = { caseRef?: string; doc?: { docType: string; version: number }; name?: string };
type Row = { id: string; entityType: string; entityId: string | null; metadata: Prisma.JsonValue };
type Delegate = { findMany(args: object): Promise<{ id: string; caseId: string | null }[]> };

// Every model with a caseId column, from the schema: new models are covered without a change here.
const WITH_CASE = new Set(Prisma.dmmf.datamodel.models.filter((m) => m.fields.some((f) => f.name === "caseId")).map((m) => m.name));
const delegate = (model: string) => (db as unknown as Record<string, Delegate>)[model[0].toLowerCase() + model.slice(1)];

export async function auditReferences(rows: Row[]): Promise<Map<string, AuditReference>> {
  const idsByType = new Map<string, string[]>();
  for (const r of rows) if (r.entityId) idsByType.set(r.entityType, [...(idsByType.get(r.entityType) ?? []), r.entityId]);
  const caseOf = new Map<string, string>(); // "<type>:<id>" → caseId
  const named = new Map<string, AuditReference>();
  await Promise.all(
    [...idsByType].map(async ([type, ids]) => {
      const where = { id: { in: ids } };
      const key = (id: string) => `${type}:${id}`;
      const link = (list: { id: string; caseId: string | null }[]) => list.forEach((x) => x.caseId && caseOf.set(key(x.id), x.caseId));
      switch (type) {
        case "Case":
          return ids.forEach((id) => caseOf.set(key(id), id));
        case "User":
          return (await db.user.findMany({ where, select: { id: true, email: true } })).forEach((u) => named.set(key(u.id), { name: u.email }));
        case "Organization":
          return (await db.organization.findMany({ where, select: { id: true, legalName: true } })).forEach((o) => o.legalName && named.set(key(o.id), { name: o.legalName }));
        case "Agency":
          return (await db.agency.findMany({ where, select: { id: true, organization: { select: { legalName: true } } } })).forEach(
            (a) => a.organization.legalName && named.set(key(a.id), { name: a.organization.legalName }),
          );
        case "DocumentVersion": {
          const docs = await db.documentVersion.findMany({ where, select: { id: true, caseId: true, docType: true, version: true } });
          docs.forEach((d) => named.set(key(d.id), { doc: { docType: d.docType, version: d.version } }));
          return link(docs);
        }
        case "Deal":
          return link((await db.deal.findMany({ where, select: { id: true, offer: { select: { caseId: true } } } })).map((x) => ({ id: x.id, caseId: x.offer.caseId })));
        case "Channel":
          return link((await db.channel.findMany({ where, select: { id: true, offer: { select: { caseId: true } } } })).map((x) => ({ id: x.id, caseId: x.offer.caseId })));
        case "Handover":
          return link((await db.handover.findMany({ where, select: { id: true, deal: { select: { offer: { select: { caseId: true } } } } } })).map((x) => ({ id: x.id, caseId: x.deal.offer.caseId })));
        case "PurchasePriceRecord": {
          // No relation to Deal in the schema: through its dealId.
          const prices = await db.purchasePriceRecord.findMany({ where, select: { id: true, dealId: true } });
          const deals = await db.deal.findMany({ where: { id: { in: prices.map((p) => p.dealId) } }, select: { id: true, offer: { select: { caseId: true } } } });
          return link(prices.map((p) => ({ id: p.id, caseId: deals.find((d) => d.id === p.dealId)?.offer.caseId ?? null })));
        }
        default:
          if (WITH_CASE.has(type)) link(await delegate(type).findMany({ where, select: { id: true, caseId: true } }));
      }
    }),
  );
  const caseIdOf = (r: Row) => {
    const linked = r.entityId ? caseOf.get(`${r.entityType}:${r.entityId}`) : undefined;
    const meta = (r.metadata as { caseId?: unknown } | null)?.caseId;
    return linked ?? (typeof meta === "string" ? meta : undefined);
  };
  const caseIds = [...new Set(rows.map(caseIdOf).filter((id): id is string => !!id))];
  const refs = new Map((await db.case.findMany({ where: { id: { in: caseIds } }, select: { id: true, reference: true } })).map((c) => [c.id, c.reference]));
  return new Map(
    rows.map((r) => {
      const caseId = caseIdOf(r);
      return [r.id, { ...(r.entityId && named.get(`${r.entityType}:${r.entityId}`)), ...(caseId && refs.has(caseId) && { caseRef: refs.get(caseId) }) }];
    }),
  );
}
