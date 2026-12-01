import type { AppEnvironment } from "@prisma/client";
import { db } from "@/lib/db";
import { OPEN_DEAL } from "@/lib/domain/deal-machine";
import { eligibleListings } from "@/lib/services/marketplace";
import { listOffers } from "@/lib/services/offers";

// What /agency/feed lists for an agency firm (U10): the COLLECT offers it may see (C01, U0 summary) and
// any legacy listings still open in its jurisdictions. The dashboard's "Otevřené nabídky" tile counts
// the same rows. A firm not yet approved sees no feed (the dashboard admits it before approval).
// U12: `proposed` marks offers where the firm's own proposal is still open (it waits, it doesn't propose again).
// Expiry is lazy (deals.ts expireIfDue), so an open deal past its expiresAt counts as gone here too.
export async function agencyFeed(userId: string, agency: { id: string; organizationId: string; status: string }, environment: AppEnvironment) {
  if (agency.status !== "approved") return { listings: [], offers: [] };
  const [listings, collect] = await Promise.all([eligibleListings(agency.id), listOffers(userId, agency.organizationId, "COLLECT", environment)]);
  const offers = collect.ok ? collect.offers : [];
  const open = await db.deal.findMany({
    where: {
      counterpartyOrgId: agency.organizationId, offerId: { in: offers.map((o) => o.id) }, status: { in: OPEN_DEAL },
      OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }],
    },
    select: { offerId: true },
  });
  return { listings, offers: offers.map((o) => ({ ...o, proposed: open.some((d) => d.offerId === o.id) })) };
}
