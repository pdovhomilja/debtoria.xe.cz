import { OfferDetailPage } from "../../../_offers/offer-pages";

export default function Page({ params, searchParams }: PageProps<"/[locale]/panel/vymahat/nabidky/[id]">) {
  return OfferDetailPage({ type: "COLLECT", params, searchParams });
}
