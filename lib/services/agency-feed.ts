import type { AppEnvironment } from "@prisma/client";
import { eligibleListings } from "@/lib/services/marketplace";
import { listOffers } from "@/lib/services/offers";

// What /agency/feed lists for an agency firm (U10): the COLLECT offers it may see (C01, U0 summary) and
// any legacy listings still open in its jurisdictions. The dashboard's "Otevřené nabídky" tile counts
// the same rows. A firm not yet approved sees no feed (the dashboard admits it before approval).
export async function agencyFeed(userId: string, agency: { id: string; organizationId: string; status: string }, environment: AppEnvironment) {
  if (agency.status !== "approved") return { listings: [], offers: [] };
  const [listings, collect] = await Promise.all([eligibleListings(agency.id), listOffers(userId, agency.organizationId, "COLLECT", environment)]);
  return { listings, offers: collect.ok ? collect.offers : [] };
}
