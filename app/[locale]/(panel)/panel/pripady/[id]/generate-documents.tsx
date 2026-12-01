import { randomUUID } from "node:crypto";
import { t, type Dict } from "@/lib/i18n/t";
import { fmtMoney, fmtPct } from "@/lib/i18n/format";
import type { Locale } from "@/lib/i18n/locales";
import type { DocumentButton } from "@/lib/services/documents";
import { generateDocumentAction } from "./dokumenty/actions";

const BUTTON =
  "inline-flex w-fit items-center gap-3 rounded-[32px] bg-accent px-5 py-2 text-[13px] font-medium text-white transition-colors hover:bg-accent-hover disabled:cursor-not-allowed disabled:bg-ink/30";

// "Připravit dokument" (U01): reminder, pre-suit draft, lawsuit draft, each enabled by the generator's
// own checks (documentButtons) or disabled with the reason. Shown on the Dokumenty tab and the card
// overview.
export function GenerateDocuments({ locale, dict, caseId, buttons }: { locale: Locale; dict: Dict; caseId: string; buttons: DocumentButton[] }) {
  const tg = (k: string, vars: Record<string, string | number> = {}) => t(dict, `panel.card.documents.generate.${k}`, vars, locale);
  const blocked = (b: Extract<DocumentButton, { state: "blocked" }>) => {
    const { refusal } = b;
    if (refusal.code === "WRONG_STAGE") return tg(`blocked.WRONG_STAGE.${b.type}`);
    if (refusal.code === "MISSING_FIELDS") return tg("blocked.MISSING_FIELDS", { fields: refusal.fields.map((f) => tg(`field.${f.replace(".", "_")}`)).join(", ") });
    return tg(`blocked.${refusal.code}`);
  };
  return (
    <>
      <h2 className="font-display text-xl font-medium">{tg("title")}</h2>
      <p className="max-w-2xl text-sm text-ink/70">{tg("note")}</p>
      <ul className="flex flex-col gap-4">
        {buttons.map((b) => (
          <li key={b.type}>
            <form action={generateDocumentAction} className="flex flex-col gap-1">
              <input type="hidden" name="locale" value={locale} />
              <input type="hidden" name="caseId" value={caseId} />
              <input type="hidden" name="type" value={b.type} />
              <input type="hidden" name="idempotencyKey" value={randomUUID()} />
              {b.state === "order" ? <input type="hidden" name="order" value="1" /> : null}
              <button
                type="submit"
                data-generate={b.type}
                disabled={b.state === "blocked"}
                aria-describedby={b.state === "blocked" ? `blocked-${b.type}` : undefined}
                className={BUTTON}
              >
                <span>
                  {b.state === "order"
                    ? tg("order", { name: tg(`type.${b.type}`), price: fmtMoney(b.price.price, b.price.currency, locale) })
                    : tg(`type.${b.type}`)}
                </span>
                <span aria-hidden>→</span>
              </button>
              {b.state === "blocked" ? (
                <p id={`blocked-${b.type}`} data-blocked={b.type} className="max-w-2xl text-sm text-ink/70">
                  {blocked(b)}
                </p>
              ) : null}
              {b.state === "order" ? <p className="max-w-2xl text-sm text-ink/70">{tg("orderNote", { vatPct: fmtPct(b.price.vatPct, locale) })}</p> : null}
            </form>
          </li>
        ))}
      </ul>
    </>
  );
}
