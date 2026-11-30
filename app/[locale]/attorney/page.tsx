import Link from "next/link";
import { notFound } from "next/navigation";
import { db } from "@/lib/db";
import { getDictionary } from "@/lib/i18n/dictionaries";
import { isLocale } from "@/lib/i18n/locales";
import { t } from "@/lib/i18n/t";
import { fmtDate } from "@/lib/i18n/format";
import { requireRole } from "@/lib/authz";
import { attorneyOrders } from "@/lib/services/legal-orders";
import { Badge, Card, Table } from "@/components/ui";

// The attorney's orders (B14). Until support verifies the profile, only its status is shown.
export default async function AttorneyHome({ params }: PageProps<"/[locale]/attorney">) {
  const { locale } = await params;
  if (!isLocale(locale)) notFound();
  const { user } = await requireRole("ATTORNEY");
  const dict = await getDictionary(locale);
  const tr = (k: string) => t(dict, `attorney.${k}`, {}, locale);
  const profile = await db.attorneyProfile.findUnique({ where: { userId: user.id }, select: { firmName: true, cakNumber: true, status: true } });
  const orders = profile?.status === "VERIFIED" ? await attorneyOrders(user.id) : [];

  return (
    <div className="flex flex-col gap-8">
      <h1 className="font-display text-[clamp(40px,5vw,72px)] font-medium leading-[0.85] tracking-[-0.03em]">{tr("orders")}.</h1>
      <Card>
        <p className="text-sm">
          {profile ? `${profile.firmName} · ČAK ${profile.cakNumber} · ` : null}
          <Badge tone={profile?.status === "VERIFIED" ? "success" : "danger"}>{tr(`profile.${profile?.status ?? "MISSING"}`)}</Badge>
        </p>
      </Card>
      {orders.length === 0 ? (
        <p className="text-sm text-ink/70">{tr("empty")}</p>
      ) : (
        <div className="overflow-x-auto">
          <Table>
            <thead>
              <tr>
                <th>{tr("case")}</th>
                <th>{tr("scope")}</th>
                <th>{tr("statusLabel")}</th>
                <th>{tr("orderedAt")}</th>
              </tr>
            </thead>
            <tbody>
              {orders.map((o) => (
                <tr key={o.id}>
                  <td className="font-mono">
                    <Link href={`/${locale}/attorney/zakazky/${o.id}`} className="underline hover:text-accent">
                      {o.case.reference}
                    </Link>
                  </td>
                  <td>{t(dict, `panel.card.attorney.scopeName.${o.scope}`, {}, locale)}</td>
                  <td>
                    <Badge>{t(dict, `panel.card.attorney.status.${o.status}`, {}, locale)}</Badge>
                  </td>
                  <td className="font-mono">{fmtDate(o.createdAt, locale)}</td>
                </tr>
              ))}
            </tbody>
          </Table>
        </div>
      )}
    </div>
  );
}
