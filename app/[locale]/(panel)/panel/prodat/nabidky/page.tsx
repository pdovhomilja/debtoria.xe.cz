import { OfferListPage } from "../../_offers/offer-pages";

export default function Page({ params }: PageProps<"/[locale]/panel/prodat/nabidky">) {
  return OfferListPage({ type: "SELL", params });
}
