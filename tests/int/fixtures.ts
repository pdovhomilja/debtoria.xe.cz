import { randomUUID } from "node:crypto";
import type { KycStatus, MemberRole, PrismaClient, UserRole } from "@prisma/client";

// Named test actors (tickets "How to work these"). Each person has their own org,
// except the worker A_w, who works in A's org. The variants of A and B are separate
// firms so a test can use them without affecting A or B.
export const PEOPLE = [
  "A",
  "A_w",
  "B",
  "C",
  "X",
  "Y",
  "X0",
  "Z",
  "S",
  "L",
  "A_unverified",
  "A_suspended",
  "B_unverified",
  "B_suspended",
] as const;

export type Person = (typeof PEOPLE)[number];

type Spec = {
  role: UserRole;
  membership: MemberRole;
  kyc: KycStatus;
  agency?: "approved" | "pending";
  orgOf?: Person;
};

const SPECS: Record<Person, Spec> = {
  A: { role: "CREDITOR", membership: "OWNER", kyc: "VERIFIED" },
  A_w: { role: "CREDITOR", membership: "WORKER", kyc: "VERIFIED", orgOf: "A" },
  B: { role: "CREDITOR", membership: "OWNER", kyc: "VERIFIED" },
  C: { role: "CREDITOR", membership: "OWNER", kyc: "VERIFIED" },
  X: { role: "AGENCY_MEMBER", membership: "OWNER", kyc: "VERIFIED", agency: "approved" },
  Y: { role: "AGENCY_MEMBER", membership: "OWNER", kyc: "VERIFIED", agency: "approved" },
  X0: { role: "AGENCY_MEMBER", membership: "OWNER", kyc: "VERIFIED", agency: "pending" },
  Z: { role: "CREDITOR", membership: "OWNER", kyc: "VERIFIED" },
  S: { role: "SUPPORT", membership: "OWNER", kyc: "VERIFIED" },
  L: { role: "CREDITOR", membership: "OWNER", kyc: "VERIFIED" },
  A_unverified: { role: "CREDITOR", membership: "OWNER", kyc: "NOT_STARTED" },
  A_suspended: { role: "CREDITOR", membership: "OWNER", kyc: "SUSPENDED" },
  B_unverified: { role: "CREDITOR", membership: "OWNER", kyc: "NOT_STARTED" },
  B_suspended: { role: "CREDITOR", membership: "OWNER", kyc: "SUSPENDED" },
};

type Created = { user: { id: string; email: string }; org: { id: string; legalName: string } };

export type Fixtures = Record<Person, Created> & {
  D: { id: string; name: string };
};

export async function createFixtures(db: PrismaClient): Promise<Fixtures> {
  const out = {} as Record<Person, Created>;

  for (const key of PEOPLE) {
    const spec = SPECS[key];
    const slug = key.toLowerCase().replace(/_/g, "-");
    const org = spec.orgOf
      ? out[spec.orgOf].org
      : await db.organization.create({
          data: {
            type: "COMPANY",
            legalName: `Firma ${key} s.r.o.`,
            countryCode: "CZ",
            ...(spec.agency && { agency: { create: { status: spec.agency } } }),
          },
          select: { id: true, legalName: true },
        });
    const user = await db.user.create({
      data: {
        email: `${slug}@fixtures.test`,
        role: spec.role,
        locale: "CS",
        memberships: { create: { organizationId: org.id, role: spec.membership } },
        kyc: { create: { status: spec.kyc } },
        mfaEnabled: true, // E03: every fixture person has a confirmed second factor; tests without it turn it off
        // Bank iD result (A05): verified and suspended people have a settled sandbox row; unverified none.
        ...((spec.kyc === "VERIFIED" || spec.kyc === "SUSPENDED") && {
          identities: {
            create: {
              status: spec.kyc,
              provider: "fixture",
              environment: "sandbox",
              stateHash: randomUUID(),
              nonceHash: randomUUID(),
              completedAt: new Date(),
              ...(spec.kyc === "VERIFIED" ? { verifiedAt: new Date() } : { suspendedAt: new Date() }),
            },
          },
        }),
        // Representation (A06): verified owners may act for their own firm; support checked it.
        ...(spec.kyc === "VERIFIED" &&
          spec.membership === "OWNER" && {
            representations: { create: { orgId: org.id, status: "VERIFIED", checkedAt: new Date() } },
          }),
      },
      select: { id: true, email: true },
    });
    out[key] = { user, org };
  }

  const D = await db.debtor.create({
    data: { type: "COMPANY", name: "Dlužník D s.r.o.", countryCode: "CZ", email: "d@fixtures.test" },
    select: { id: true, name: true },
  });

  return { ...out, D };
}
