import { notFound } from "next/navigation";
import { getDictionary } from "@/lib/i18n/dictionaries";
import { isLocale } from "@/lib/i18n/locales";
import { t } from "@/lib/i18n/t";
import { labelOr } from "@/lib/i18n/labels";
import { requireRole } from "@/lib/authz";
import { db } from "@/lib/db";
import { MODULES, readiness } from "@/lib/services/readiness";
import { Badge, Card } from "@/components/ui";
import { setProdatAction } from "./actions";

const FIELD = "w-full min-w-64 rounded-[5px] border border-rule bg-transparent p-2 text-sm outline-none focus:border-accent";
const PRIMARY =
  "inline-flex items-center gap-3 rounded-[32px] bg-accent px-4 py-1.5 text-[13px] font-medium text-white transition-colors hover:bg-accent-hover";

// Production readiness (E04): per module, every config, fee schedule, plan, template and provider that
// is missing or TEST in production. Production actions refuse with exactly these items.
export default async function AdminReadinessPage({ params, searchParams }: PageProps<"/[locale]/admin/pripravenost">) {
  const { locale } = await params;
  if (!isLocale(locale)) notFound();
  await requireRole("ADMIN");
  const dict = await getDictionary(locale);
  const tr = (key: string, vars: Record<string, string | number> = {}) => t(dict, `admin.readiness.${key}`, vars, locale);
  const sections = await Promise.all(MODULES.map(async (module) => ({ module, items: await readiness(db, module) })));
  const modules = await db.config.findUnique({ where: { key_environment: { key: "modules", environment: "production" } } });
  const prodatOn = (modules?.value as { sell?: boolean } | undefined)?.sell === true;
  const refused = (await searchParams).refused;
  // U08: every item by its name: module, setting (D1–D7), plan, template and provider, never the code.
  const plans = new Map((await db.plan.findMany({ where: { environment: "production" }, select: { code: true, name: true } })).map((p) => [p.code, p.name]));
  const itemName = (kind: string, code: string) => {
    if (kind === "module" || kind === "feeSchedule") return tr(`module.${code.toLowerCase()}`);
    if (kind === "plan") return code === "*" ? tr("noPlan") : (plans.get(code) ?? code);
    if (kind === "template") return labelOr(dict, locale, `panel.card.documents.type.${code}`, code);
    return labelOr(dict, locale, `admin.readiness.${kind}.${code}`, code); // config (d1–d7), provider
  };

  return (
    <div className="flex flex-col gap-10">
      <h1 className="font-display text-[clamp(40px,5vw,72px)] font-medium leading-[0.85] tracking-[-0.03em]">{tr("title")}.</h1>
      <p className="max-w-2xl text-sm text-ink/70">{tr("intro")}</p>
      {typeof refused === "string" ? (
        <Card className="border-signal-yellow">
          <p className="text-sm">{tr("refused", { code: labelOr(dict, locale, `admin.readiness.refusedCode.${refused}`, refused) })}</p>
        </Card>
      ) : null}

      {sections.map(({ module, items }) => (
        <section key={module} data-module={module}>
          <div className="flex items-center justify-between border-b border-ink pb-2 font-mono text-[11px] uppercase tracking-[0.14em]">
            <span>{tr(`module.${module}`)}</span>
            <Badge tone={items.length ? "default" : "success"}>{items.length ? tr("blocked", { n: items.length }) : tr("ready")}</Badge>
          </div>
          {items.length ? (
            <ul className="divide-y divide-rule pt-2">
              {items.map((i) => (
                <li key={i.key} data-item={i.key} className="flex items-center justify-between gap-4 py-2 text-sm">
                  <span>
                    {tr(`kind.${i.key.split(":")[0]}`)}: {itemName(i.key.split(":")[0], i.key.split(":")[1])}
                  </span>
                  <Badge>{tr(`state.${i.state}`)}</Badge>
                </li>
              ))}
            </ul>
          ) : null}
        </section>
      ))}

      <Card>
        <form action={setProdatAction} className="flex flex-col gap-3">
          <h2 className="font-medium">{tr("prodat.title")}</h2>
          <p className="text-sm text-ink/70">{tr(prodatOn ? "prodat.on" : "prodat.off")}</p>
          <input type="hidden" name="locale" value={locale} />
          <input type="hidden" name="enabled" value={prodatOn ? "false" : "true"} />
          <label className="flex flex-col gap-1 text-sm">
            {tr("prodat.reason")}
            <input name="reason" required className={FIELD} />
          </label>
          <button type="submit" className={PRIMARY}>
            {tr(prodatOn ? "prodat.turnOff" : "prodat.turnOn")}
          </button>
        </form>
      </Card>
    </div>
  );
}
