import { OfferListPage } from "../../_offers/offer-pages";

export default function Page({ params }: PageProps<"/[locale]/panel/vymahat/nabidky">) {
  return OfferListPage({ type: "COLLECT", params });
}
