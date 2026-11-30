import { notFound } from "next/navigation";
import { getDictionary } from "@/lib/i18n/dictionaries";
import { isLocale } from "@/lib/i18n/locales";
import { t } from "@/lib/i18n/t";
import { fmtDate } from "@/lib/i18n/format";
import { requireRole } from "@/lib/authz";
import { attorneyQueue } from "@/lib/services/legal-orders";
import { Badge, Table } from "@/components/ui";
import { decideAttorneyAction } from "./actions";

const PRIMARY =
  "inline-flex items-center gap-3 rounded-[32px] bg-accent px-4 py-1.5 text-[13px] font-medium text-white transition-colors hover:bg-accent-hover";
const DANGER =
  "inline-flex items-center gap-3 rounded-[32px] border border-signal px-4 py-1.5 text-[13px] text-signal transition-colors hover:bg-signal hover:text-white";

// Attorney profiles (B14): support checks the ČAK number in the ČAK register by hand, then verifies or
// rejects. Only verified attorneys appear in the client's list; rejecting ends their reads at once.
export default async function AdminAttorneysPage({ params }: PageProps<"/[locale]/admin/advokati">) {
  const { locale } = await params;
  if (!isLocale(locale)) notFound();
  const { user } = await requireRole("ADMIN", "SUPPORT");
  const dict = await getDictionary(locale);
  const tr = (k: string) => t(dict, `admin.attorneys.${k}`, {}, locale);
  const rows = (await attorneyQueue(user.id)) ?? [];

  return (
    <div className="flex flex-col gap-10">
      <h1 className="font-display text-[clamp(40px,5vw,72px)] font-medium leading-[0.85] tracking-[-0.03em]">{tr("title")}.</h1>
      <p className="max-w-2xl text-sm text-ink/70">{tr("intro")}</p>
      {rows.length === 0 ? (
        <p className="text-ink/70">{tr("empty")}</p>
      ) : (
        <div className="overflow-x-auto">
          <Table>
            <thead>
              <tr>
                <th>{tr("firm")}</th>
                <th>{tr("cak")}</th>
                <th>{tr("email")}</th>
                <th>{tr("statusLabel")}</th>
                <th>{tr("submitted")}</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.id}>
                  <td>{r.firmName}</td>
                  <td className="font-mono">{r.cakNumber}</td>
                  <td>{r.user.email}</td>
                  <td>
                    <Badge tone={r.status === "VERIFIED" ? "success" : r.status === "REJECTED" ? "danger" : undefined}>{tr(`status.${r.status}`)}</Badge>
                  </td>
                  <td className="font-mono">{fmtDate(r.createdAt, locale)}</td>
                  <td>
                    <form action={decideAttorneyAction} className="flex gap-2">
                      <input type="hidden" name="id" value={r.id} />
                      <input type="hidden" name="locale" value={locale} />
                      {r.status !== "VERIFIED" ? (
                        <button type="submit" name="decision" value="VERIFIED" className={PRIMARY}>
                          {tr("verify")}
                        </button>
                      ) : null}
                      {r.status !== "REJECTED" ? (
                        <button type="submit" name="decision" value="REJECTED" className={DANGER}>
                          {tr("reject")}
                        </button>
                      ) : null}
                    </form>
                  </td>
                </tr>
              ))}
            </tbody>
          </Table>
        </div>
      )}
    </div>
  );
}
