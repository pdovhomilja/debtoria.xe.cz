// The BMW walkthrough (E05, spec §1.2 and T36): the synthetic case F1 through SPRAVOVAT to the attorney
// order, on two separate clones; clone 1 is then handed to an agency, clone 2 sold to a buyer who carries
// on with it. Every step goes through the same services the screens call, in the sandbox.
//
// Run (throwaway Postgres + MinIO, a database whose name contains "test"; it is emptied first):
//   DATABASE_URL=… MINIO_*=… tsx --conditions=react-server scripts/acceptance-walkthrough.ts
// tests/int/T36-audit.test.ts runs the same function with MinIO stood in.
// stdout carries step names, IDs, stages and amounts only, never debtor data (T36 sentinel check).
import type { PrismaClient } from "@prisma/client";
import { F1, syntheticInvoicePdf } from "@/prisma/f1";
import { seedPriceList } from "@/prisma/price-list";
import { seedDocumentTemplates } from "@/prisma/document-templates";
import type { Fixtures } from "@/tests/int/fixtures";
import { createClaimCase, addClaimItem, confirmClaimItem, activateCase } from "@/lib/services/claims";
import { saveRepoRate, setInterestSettings, readInterest } from "@/lib/services/interest";
import { generateCaseDocument } from "@/lib/services/documents";
import { sendReminder, sendPresuit } from "@/lib/services/dispatch";
import { orderLegalReview, respondToOrder, issueDocument } from "@/lib/services/legal-orders";
import { publishOffer, expressInterest, placeBindingOffer } from "@/lib/services/offers";
import { proposeTerms, approveDeal, confirmDeal } from "@/lib/services/deals";
import { runHandover, confirmPurchasePrice, uploadCompletionEvidence, verifyCompletion } from "@/lib/services/handover";
import { recordPayment, readBalance } from "@/lib/services/debtor-payments";

const ENV = "sandbox" as const;
// Interest and documents are computed as of one fixed day, so the numbers repeat run after run.
const AS_OF = "2026-11-30";
// Invented debtor e-mail (the reminder and the pre-suit letter go to the sandbox outbox).
const DEBTOR_EMAIL = "fakturace@modra-kotva.example";

// Debtor data that must never reach stdout or the audit export.
export const WALKTHROUGH_SENTINELS = [F1.debtor.name, F1.debtor.vatId, F1.debtor.address.street, F1.debtor.address.city, DEBTOR_EMAIL, F1.invoices[0].sourceId];

type Log = (line: string) => void;
type Result = { ok: true } | { ok: false; code: string };

function must<T extends Result>(step: string, r: T): Extract<T, { ok: true }> {
  if (!r.ok) throw new Error(`${step}: ${r.code}`);
  return r as Extract<T, { ok: true }>;
}

// Settings the walkthrough needs, created only where missing (an existing row is left as it is).
async function settings(db: PrismaClient, f: Fixtures) {
  const configs: Record<string, object> = {
    modules: { manage: true, collect: true, sell: true },
    d1: { feeScheduleVersion: { COLLECT: 1, SELL: 1 } },
    d2: { bindingMoment: "SECOND_APPROVAL", feePaidBeforeU3: false, purchasePriceBeforeU3: true, contractSignature: "SANDBOX_QES", completionVerifiedBy: "SUPPORT" },
    d3: { u1MaxDays: 14, revealPartiesAt: "U2_CONFIRMATION", handoverPackage: "LISTED_DOCS_ONLY" },
    d4: { minManageStage: "LAWSUIT_DRAFTED", allowOnClientInstruction: true, manualAgencyCheck: true },
  };
  for (const [key, value] of Object.entries(configs)) {
    await db.config.upsert({ where: { key_environment: { key, environment: ENV } }, update: {}, create: { key, environment: ENV, status: "TEST", value } });
  }
  await seedPriceList(db);
  await seedDocumentTemplates(db);
  // Two clones in one month need more than the FREE plan's one case; drafts beyond the reminder need a paid plan.
  if (!(await db.subscription.findFirst({ where: { orgId: f.A.org.id } }))) {
    const end = new Date(Date.now() + 30 * 864e5);
    await db.subscription.create({ data: { orgId: f.A.org.id, planCode: "SCALE", period: "MONTH", status: "TRIALING", trialEndsAt: end, currentPeriodEnd: end } });
  }
  // Invented repo rates (TEST sources), entered by support as on /admin.
  for (const rate of [{ validFrom: "2026-01-01", ratePct: "3.50" }, { validFrom: "2026-07-01", ratePct: "4.00" }]) {
    must("repo rate", await saveRepoRate(f.S.user.id, { ...rate, sourceUrl: `https://example.test/TEST-repo-${rate.validFrom}` }, ENV));
  }
}

// An attorney account as signup creates it, verified by support (ČAK checked by hand).
async function attorney(db: PrismaClient) {
  const n = Date.now();
  const user = await db.user.create({ data: { email: `advokat-${n}@walkthrough.test`, role: "ATTORNEY" } });
  const org = await db.organization.create({ data: { type: "COMPANY", legalName: `AK Průchod ${n}`, countryCode: "CZ" } });
  await db.membership.create({ data: { userId: user.id, organizationId: org.id, role: "OWNER" } });
  await db.attorneyProfile.create({ data: { userId: user.id, cakNumber: `WT-${n}`, firmName: org.legalName, status: "VERIFIED", verifiedById: null } });
  return user.id;
}

// F1 through SPRAVOVAT: four invoices → 400 000 Kč → interest → reminder sent → pre-suit draft → the attorney
// issues the pre-suit letter → sent → lawsuit draft → attorney order of the lawsuit draft.
async function manageToAttorneyOrder(f: Fixtures, lawyer: string, clone: string, log: Log): Promise<{ caseId: string; interestTotal: string }> {
  const A = f.A.user.id;
  const { caseId } = must("intake", await createClaimCase(A, f.A.org.id, { debtor: { ...F1.debtor, email: DEBTOR_EMAIL }, debtorKind: F1.debtorKind }, ENV));
  log(`${clone} · case ${caseId} · created`);
  for (const inv of F1.invoices) {
    const file = { name: `${inv.sourceId}.pdf`, type: "application/pdf", bytes: syntheticInvoicePdf(inv.sourceId) };
    const { itemId } = must("invoice", await addClaimItem(A, caseId, { ...inv, sourceId: `${inv.sourceId}-${clone}` }, file, ENV));
    must("confirm invoice", await confirmClaimItem(A, itemId, ENV));
    log(`${clone} · claim item ${itemId} · ${inv.principal} CZK confirmed`);
  }
  must("activate", await activateCase(A, caseId, ENV));
  must("interest", await setInterestSettings(A, caseId, { mode: "STATUTORY", recoveryCosts: false }, ENV));
  const interest = must("read interest", await readInterest(A, caseId, AS_OF)).value.result;
  if (!interest.ok) throw new Error(`interest: ${interest.code}`);
  const kc = (halere: number) => (halere / 100).toFixed(2);
  const total = kc(interest.balance.total);
  log(`${clone} · principal ${kc(interest.balance.principal)} · late interest ${kc(interest.balance.lateInterest)} · total ${total} CZK as of ${AS_OF}`);

  const reminder = must("reminder", await generateCaseDocument(A, caseId, "REMINDER", ENV, AS_OF));
  must("send reminder", await sendReminder(A, reminder.id, `wt-${clone}-reminder`, ENV));
  log(`${clone} · reminder ${reminder.id} · sent`);
  const presuit = must("pre-suit draft", await generateCaseDocument(A, caseId, "PRESUIT_DRAFT", ENV, AS_OF));
  log(`${clone} · pre-suit working draft ${presuit.id}`);
  const review = must("pre-suit order", await orderLegalReview(A, caseId, { attorneyUserId: lawyer, scope: "REVIEW_PRESUIT", docVersionIds: [presuit.id] }, ENV));
  must("attorney accepts", await respondToOrder(lawyer, review.orderId, { decision: "ACCEPT", conflictFree: true }, ENV));
  const issued = must("attorney issues", await issueDocument(lawyer, review.orderId, { type: "application/pdf", bytes: syntheticInvoicePdf(`VYZVA-${clone}`) }, ENV));
  must("send pre-suit", await sendPresuit(A, issued.id, `wt-${clone}-presuit`, ENV));
  log(`${clone} · pre-suit letter ${issued.id} · issued by attorney (order ${review.orderId}) · sent`);
  const lawsuit = must("lawsuit draft", await generateCaseDocument(A, caseId, "LAWSUIT_DRAFT", ENV, AS_OF));
  log(`${clone} · lawsuit working draft ${lawsuit.id}`);
  const order = must("lawsuit order", await orderLegalReview(A, caseId, { attorneyUserId: lawyer, scope: "REVIEW_LAWSUIT", docVersionIds: [lawsuit.id] }, ENV));
  log(`${clone} · attorney order ${order.orderId} · REQUESTED`);
  return { caseId, interestTotal: total };
}

// Clone 1 → VYMÁHAT: A publishes, agency X proposes terms, both approve, the handover gives X the mandate.
async function toAgency(f: Fixtures, caseId: string, log: Log): Promise<string> {
  const offer = must("collect offer", await publishOffer(f.A.user.id, caseId, "COLLECT", ENV));
  const ch = must("agency interest", await expressInterest(f.X.user.id, f.X.org.id, offer.offerId, ENV));
  const p = must("agency terms", await proposeTerms(f.X.user.id, f.X.org.id, ch.channelId, { commissionPct: "20" }, ENV));
  must("owner approves", await approveDeal(f.A.user.id, f.A.org.id, p.versionId, ENV));
  const agreed = must("agency confirms", await confirmDeal(f.X.user.id, f.X.org.id, p.versionId, `wt-collect-${caseId}`, ENV));
  log(`clone 1 · offer ${offer.offerId} · deal ${agreed.dealId} · version ${p.versionId} · AGREED`);
  const h = must("handover", await runHandover(f.X.user.id, f.X.org.id, agreed.dealId, ENV));
  if (h.status !== "DONE") throw new Error(`handover: ${h.status}`);
  log(`clone 1 · handover of deal ${agreed.dealId} · DONE · agency mandate active`);
  return agreed.dealId;
}

// Clone 2 → PRODAT: A publishes, buyer B places a binding offer, both approve; price confirmed by both,
// support verifies the completion evidence, B becomes the owner and records the debtor's first payment.
async function toBuyer(f: Fixtures, caseId: string, log: Log): Promise<string> {
  const offer = must("sell offer", await publishOffer(f.A.user.id, caseId, "SELL", ENV, { evidenceLevel: "DOCUMENTED" }));
  const bid = must("binding offer", await placeBindingOffer(f.B.user.id, f.B.org.id, offer.offerId, { price: "250000" }, ENV));
  must("buyer approves", await approveDeal(f.B.user.id, f.B.org.id, bid.versionId, ENV));
  const agreed = must("seller confirms", await confirmDeal(f.A.user.id, f.A.org.id, bid.versionId, `wt-sell-${caseId}`, ENV));
  const dealId = agreed.dealId;
  log(`clone 2 · offer ${offer.offerId} · deal ${dealId} · version ${bid.versionId} · AGREED`);
  must("handover", await runHandover(f.A.user.id, f.A.org.id, dealId, ENV));
  must("buyer confirms price", await confirmPurchasePrice(f.B.user.id, f.B.org.id, dealId, ENV));
  must("seller confirms price", await confirmPurchasePrice(f.A.user.id, f.A.org.id, dealId, ENV));
  const evidence = must("completion evidence", await uploadCompletionEvidence(f.B.user.id, f.B.org.id, dealId, { type: "application/pdf", bytes: syntheticInvoicePdf("UHRADA-KUPNI-CENY") }, ENV));
  const done = must("support verifies", await verifyCompletion(f.S.user.id, dealId, evidence.id, ENV));
  if (done.status !== "DONE") throw new Error(`handover: ${done.status}`);
  log(`clone 2 · handover of deal ${dealId} · DONE · owner is the buyer`);

  const paid = must("buyer records payment", await recordPayment(f.B.user.id, caseId, { paidOn: AS_OF, amount: "50000.00", externalRef: `WT-${caseId}` }, ENV));
  const balance = must("buyer balance", await readBalance(f.B.user.id, caseId));
  log(`clone 2 · buyer payment ${paid.paymentId} · balance ${balance.value.total} CZK`);
  return dealId;
}

export async function runWalkthrough(db: PrismaClient, f: Fixtures, log: Log) {
  await settings(db, f);
  const lawyer = await attorney(db);
  const one = await manageToAttorneyOrder(f, lawyer, "clone 1", log);
  const two = await manageToAttorneyOrder(f, lawyer, "clone 2", log);
  const agencyDeal = await toAgency(f, one.caseId, log);
  const saleDeal = await toBuyer(f, two.caseId, log);
  log("walkthrough done");
  return { agency: { caseId: one.caseId, dealId: agencyDeal }, sale: { caseId: two.caseId, dealId: saleDeal }, interestTotal: one.interestTotal };
}

async function main() {
  const url = process.env.DATABASE_URL;
  if (!url || !new URL(url).pathname.includes("test")) throw new Error("the walkthrough empties its database: DATABASE_URL must name a throwaway database containing 'test'");
  const { db } = await import("@/lib/db");
  const { createFixtures } = await import("@/tests/int/fixtures");
  const tables = await db.$queryRaw<{ tablename: string }[]>`SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename <> '_prisma_migrations'`;
  await db.$executeRawUnsafe(`TRUNCATE ${tables.map((t) => `"${t.tablename}"`).join(", ")} RESTART IDENTITY CASCADE`);
  const f = await createFixtures(db);
  const r = await runWalkthrough(db, f, (line) => console.log(line));
  console.log(JSON.stringify(r));
  await db.$disconnect();
}

if (process.argv[1]?.endsWith("acceptance-walkthrough.ts")) {
  main().catch((e: unknown) => {
    console.error(e instanceof Error ? e.message : e);
    process.exit(1);
  });
}
