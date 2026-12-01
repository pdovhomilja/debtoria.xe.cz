import { notFound } from "next/navigation";
import { getDictionary } from "@/lib/i18n/dictionaries";
import { isLocale } from "@/lib/i18n/locales";
import { t } from "@/lib/i18n/t";
import { fmtDate, fmtMoney } from "@/lib/i18n/format";
import { documentLabel } from "@/lib/i18n/labels";
import { requireCreditorOrg } from "@/lib/authz";
import { readArchive } from "@/lib/services/cases";
import { Badge, Card, Table } from "@/components/ui";

// D05/U07: the firm that sold the case reads its own history up to the completion. Read only: no forms,
// no links into the live case.
export default async function CaseArchivePage({ params }: PageProps<"/[locale]/panel/pripady/[id]/archiv">) {
  const { locale, id } = await params;
  if (!isLocale(locale)) notFound();
  const { user } = await requireCreditorOrg();
  const result = await readArchive(user.id, id);
  if (!result.ok) notFound();
  const dict = await getDictionary(locale);
  const a = result.value;
  const tr = (k: string, vars: Record<string, string | number> = {}) => t(dict, `panel.archive.${k}`, vars, locale);
  const state = (s: string | null) => (s ? t(dict, `common.status.${s}`, {}, locale) : "—");
  const date = (d: Date | null) => (d ? fmtDate(d, locale) : "—");
  const message = (m: (typeof a.messages)[number]) =>
    m.kind === "FREE" ? (m.body ?? "") : t(dict, `panel.channel.kind.${m.structuredType}`, {}, locale);

  return (
    <div className="flex flex-col gap-8">
      <div className="flex flex-wrap items-baseline justify-between gap-x-6 gap-y-3">
        <h1 className="font-mono text-[clamp(28px,3.5vw,48px)] tracking-[-0.01em]">{a.reference}</h1>
        <Badge>{tr("badge")}</Badge>
      </div>
      <Card className="border-signal-yellow">
        <p className="text-sm text-ink/70">{tr("intro", { date: date(a.until) })}</p>
      </Card>

      {a.sale ? (
        <Card>
          <h2 className="mb-4 text-lg">{tr("sale.title")}</h2>
          <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-8 gap-y-3 text-sm">
            <dt className="text-[11px] uppercase tracking-[0.14em] text-ink/70">{tr("sale.completedAt")}</dt>
            <dd data-field="completedAt">{date(a.until)}</dd>
            <dt className="text-[11px] uppercase tracking-[0.14em] text-ink/70">{tr("sale.price")}</dt>
            <dd data-field="salePrice">{fmtMoney(a.sale.amount.toString(), a.sale.currency, locale)}</dd>
            <dt className="text-[11px] uppercase tracking-[0.14em] text-ink/70">{tr("sale.buyer")}</dt>
            <dd data-field="buyer">{a.sale.buyerName ?? "—"}</dd>
            <dt className="text-[11px] uppercase tracking-[0.14em] text-ink/70">{tr("sale.sellerConfirmedAt")}</dt>
            <dd>{date(a.sale.sellerConfirmedAt)}</dd>
            <dt className="text-[11px] uppercase tracking-[0.14em] text-ink/70">{tr("sale.buyerConfirmedAt")}</dt>
            <dd>{date(a.sale.buyerConfirmedAt)}</dd>
          </dl>
        </Card>
      ) : null}

      <Card>
        <h2 className="mb-4 text-lg">{tr("history")}</h2>
        {a.events.length === 0 ? (
          <p className="text-sm text-ink/70">{tr("empty")}</p>
        ) : (
          <div className="overflow-x-auto">
            <Table>
              <tbody>
                {a.events.map((e) => (
                  <tr key={e.id}>
                    <td>{t(dict, `case.event.${e.type}`, {}, locale)}</td>
                    <td>{e.fromState || e.toState ? `${state(e.fromState)} → ${state(e.toState)}` : "—"}</td>
                    <td className="font-mono">{date(e.createdAt)}</td>
                  </tr>
                ))}
              </tbody>
            </Table>
          </div>
        )}
      </Card>

      <Card>
        <h2 className="mb-4 text-lg">{tr("documents")}</h2>
        {a.versions.length === 0 ? (
          <p className="text-sm text-ink/70">{tr("empty")}</p>
        ) : (
          <ul className="flex flex-col text-sm">
            {a.versions.map((v) => (
              <li key={v.id} className="border-b border-rule py-2">
                <span className="font-mono text-ink/70">{date(v.createdAt)}</span> {documentLabel(dict, locale, v)}
              </li>
            ))}
          </ul>
        )}
      </Card>

      <Card>
        <h2 className="mb-4 text-lg">{tr("payments")}</h2>
        {a.payments.length === 0 ? (
          <p className="text-sm text-ink/70">{tr("empty")}</p>
        ) : (
          <ul className="flex flex-col text-sm">
            {a.payments.map((p) => (
              <li key={p.id} className="border-b border-rule py-2">
                <span className="font-mono text-ink/70">{date(p.receivedAt ?? p.createdAt)}</span> {fmtMoney(p.amount.toString(), p.currency, locale)}
              </li>
            ))}
          </ul>
        )}
      </Card>

      <Card>
        <h2 className="mb-4 text-lg">{tr("messages")}</h2>
        {a.messages.length === 0 ? (
          <p className="text-sm text-ink/70">{tr("empty")}</p>
        ) : (
          <ul className="flex flex-col text-sm">
            {a.messages.map((m) => (
              <li key={m.id} className="border-b border-rule py-2">
                <span className="font-mono text-ink/70">{date(m.createdAt)}</span> <span className="whitespace-pre-wrap">{message(m)}</span>
              </li>
            ))}
          </ul>
        )}
      </Card>
    </div>
  );
}
