import { OfferDetailPage } from "../../../_offers/offer-pages";

export default function Page({ params, searchParams }: PageProps<"/[locale]/panel/prodat/nabidky/[id]">) {
  return OfferDetailPage({ type: "SELL", params, searchParams });
}
