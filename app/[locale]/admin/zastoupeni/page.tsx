import { notFound } from "next/navigation";
import { getDictionary } from "@/lib/i18n/dictionaries";
import { isLocale } from "@/lib/i18n/locales";
import { t } from "@/lib/i18n/t";
import { fmtDate } from "@/lib/i18n/format";
import { requireRole } from "@/lib/authz";
import { identityStatus } from "@/lib/services/identity";
import { representationQueue } from "@/lib/services/representation";
import { Badge, Table } from "@/components/ui";
import { decideRepresentationAction, suspendIdentityAction } from "./actions";

const REASON = "w-full min-w-48 rounded-[5px] border border-rule bg-transparent p-2 text-sm outline-none focus:border-accent";
const PRIMARY =
  "inline-flex items-center gap-3 rounded-[32px] bg-accent px-4 py-1.5 text-[13px] font-medium text-white transition-colors hover:bg-accent-hover";
const DANGER =
  "inline-flex items-center gap-3 rounded-[32px] border border-signal px-4 py-1.5 text-[13px] text-signal transition-colors hover:bg-signal hover:text-white";

// Support's manual check of company representation (A06): verify or reject the evidence, revoke a
// verified representation, or suspend a person's identity. Every decision needs a reason and is audited.
export default async function AdminRepresentationPage({ params }: PageProps<"/[locale]/admin/zastoupeni">) {
  const { locale } = await params;
  if (!isLocale(locale)) notFound();
  await requireRole("ADMIN", "SUPPORT");
  const dict = await getDictionary(locale);

  const rows = await representationQueue();
  const identities = new Map(await Promise.all(rows.map(async (r) => [r.user.id, (await identityStatus(r.user.id)).status] as const)));
  const sections = [
    { status: "PENDING" as const, rows: rows.filter((r) => r.status === "PENDING") },
    { status: "VERIFIED" as const, rows: rows.filter((r) => r.status === "VERIFIED") },
  ];

  return (
    <div className="flex flex-col gap-10">
      <h1 className="font-display text-[clamp(40px,5vw,72px)] font-medium leading-[0.85] tracking-[-0.03em]">
        {t(dict, "admin.representation.title", {}, locale)}.
      </h1>
      <p className="max-w-2xl text-sm text-ink/70">{t(dict, "admin.representation.intro", {}, locale)}</p>

      {sections.map((section) => (
        <section key={section.status}>
          <div className="flex items-center justify-between border-b border-ink pb-2 font-mono text-[11px] uppercase tracking-[0.14em]">
            <span>{t(dict, `admin.representation.section.${section.status}`, {}, locale)}</span>
            <span aria-hidden>({section.rows.length})</span>
          </div>
          {section.rows.length === 0 ? (
            <p className="pt-5 text-ink/70">{t(dict, "admin.representation.empty", {}, locale)}</p>
          ) : (
            <div className="overflow-x-auto">
              <Table>
                <thead>
                  <tr>
                    <th>{t(dict, "admin.representation.org", {}, locale)}</th>
                    <th>{t(dict, "admin.representation.person", {}, locale)}</th>
                    <th>{t(dict, "admin.representation.identity", {}, locale)}</th>
                    <th>{t(dict, "admin.representation.submitted", {}, locale)}</th>
                    <th>{t(dict, "admin.representation.evidence", {}, locale)}</th>
                    <th />
                  </tr>
                </thead>
                <tbody>
                  {section.rows.map((r) => (
                    <tr key={r.id}>
                      <td>
                        {r.org.legalName}
                        <span className="block font-mono text-xs text-ink/60">
                          {r.org.countryCode} {r.org.registryId ?? "—"}
                        </span>
                      </td>
                      <td>{r.user.email}</td>
                      <td>
                        <Badge tone={identities.get(r.user.id) === "VERIFIED" ? "success" : "danger"}>
                          {t(dict, `panel.identity.status.${identities.get(r.user.id)}`, {}, locale)}
                        </Badge>
                      </td>
                      <td className="font-mono">{fmtDate(r.submittedAt, locale)}</td>
                      <td>
                        {r.evidenceObjectKey ? (
                          <a href={`/${locale}/admin/zastoupeni/${r.id}/evidence`} target="_blank" rel="noreferrer" className="underline hover:text-accent">
                            {t(dict, "admin.representation.open", {}, locale)}
                          </a>
                        ) : (
                          "—"
                        )}
                      </td>
                      <td>
                        <div className="flex flex-col gap-3">
                          <form action={decideRepresentationAction} className="flex flex-col gap-2">
                            <input type="hidden" name="id" value={r.id} />
                            <input type="hidden" name="locale" value={locale} />
                            <textarea name="reason" required aria-label={t(dict, "admin.representation.reason", {}, locale)} placeholder={t(dict, "admin.representation.reason", {}, locale)} className={REASON} />
                            <div className="flex gap-2">
                              {section.status === "PENDING" ? (
                                <>
                                  <button type="submit" name="decision" value="VERIFIED" className={PRIMARY}>
                                    {t(dict, "admin.representation.verify", {}, locale)}
                                  </button>
                                  <button type="submit" name="decision" value="REJECTED" className={DANGER}>
                                    {t(dict, "admin.representation.reject", {}, locale)}
                                  </button>
                                </>
                              ) : (
                                <button type="submit" name="decision" value="REVOKED" className={DANGER}>
                                  {t(dict, "admin.representation.revoke", {}, locale)}
                                </button>
                              )}
                            </div>
                          </form>
                          {identities.get(r.user.id) === "VERIFIED" ? (
                            <form action={suspendIdentityAction} className="flex flex-col gap-2">
                              <input type="hidden" name="userId" value={r.user.id} />
                              <input type="hidden" name="locale" value={locale} />
                              <textarea name="reason" required aria-label={t(dict, "admin.representation.reason", {}, locale)} placeholder={t(dict, "admin.representation.reason", {}, locale)} className={REASON} />
                              <button type="submit" className={DANGER}>
                                {t(dict, "admin.representation.suspend", {}, locale)}
                              </button>
                            </form>
                          ) : null}
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </Table>
            </div>
          )}
        </section>
      ))}
    </div>
  );
}
