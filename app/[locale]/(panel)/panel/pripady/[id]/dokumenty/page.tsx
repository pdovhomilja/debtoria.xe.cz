import { randomUUID } from "node:crypto";
import { t } from "@/lib/i18n/t";
import { fmtDate } from "@/lib/i18n/format";
import { documentLabel } from "@/lib/i18n/labels";
import { invoiceNumbers } from "@/lib/services/document-labels";
import { documentButtons, UPLOAD_KINDS } from "@/lib/services/documents";
import { env } from "@/lib/env";
import { caseDispatches } from "@/lib/services/dispatch";
import { caseReminderJobs } from "@/lib/services/reminders";
import { requireCreditorOrg } from "@/lib/authz";
import { Card, Table } from "@/components/ui";
import { CardShell, openCard } from "../card-shell";
import { GenerateDocuments } from "../generate-documents";
import { activateRemindersAction, resumeAfterDisputeAction, sendPresuitAction, sendReminderAction, uploadDocumentAction, uploadRedactedAction } from "./actions";

const UPLOAD_RESULTS = ["UPLOADED", "BAD_FILE"];
const REDACT_RESULTS = ["REDACTED", "BAD_FILE", "NOT_FOUND"];
const SEND_RESULTS = ["SENT", "NOT_SENDABLE", "NO_RECIPIENT", "DISPUTED", "WRONG_STAGE", "SENDING", "SEND_FAILED", "NOT_FOUND"];
const PRESUIT_RESULTS = ["SENT", "NOT_ISSUED", "NOT_SENDABLE", "NO_RECIPIENT", "DISPUTED", "WRONG_STAGE", "SENDING", "SEND_FAILED", "NOT_FOUND"];
const GENERATE_RESULTS = [
  "GENERATED",
  "ORDER_REQUIRED",
  "MISSING_FIELDS",
  "WRONG_STAGE",
  "DISPUTED",
  "TEMPLATE_NOT_FOUND",
  "TEMPLATE_NOT_APPROVED",
  "NO_PLAN",
  "DOCUMENT_NOT_AVAILABLE",
  "CONFIG_NOT_APPROVED",
  "IDENTITY_REQUIRED",
  "REPRESENTATION_REQUIRED",
  "MFA_REQUIRED",
  "NOT_FOUND",
];
const AUTO_RESULTS = ["ACTIVATED", "RESUMED", "NOT_SENDABLE", "NO_RECIPIENT", "DISPUTED", "PACKAGE_REQUIRED", "INVALID", "NOT_DISPUTED"];
const BUTTON =
  "inline-flex w-fit items-center gap-3 rounded-[32px] bg-accent px-5 py-2 text-[13px] font-medium text-white transition-colors hover:bg-accent-hover";

export default async function CaseDocumentsPage({ params, searchParams }: PageProps<"/[locale]/panel/pripady/[id]/dokumenty">) {
  const { locale, dict, card } = await openCard(params);
  const { upload, redact, send, presuit, auto, generate } = await searchParams;
  const uploadKey = typeof upload === "string" ? (UPLOAD_RESULTS.includes(upload) ? upload : "FORBIDDEN") : null;
  const redactKey = typeof redact === "string" ? (REDACT_RESULTS.includes(redact) ? redact : "FORBIDDEN") : null;
  const autoKey = typeof auto === "string" ? (AUTO_RESULTS.includes(auto) ? auto : "FORBIDDEN") : null;
  const sendKey = typeof send === "string" ? (SEND_RESULTS.includes(send) ? send : "FORBIDDEN") : null;
  const generateKey = typeof generate === "string" ? (GENERATE_RESULTS.includes(generate) ? generate : "FORBIDDEN") : null;
  const presuitKey = typeof presuit === "string" ? (PRESUIT_RESULTS.includes(presuit) ? presuit : "FORBIDDEN") : null;
  const { user } = await requireCreditorOrg();
  const dispatches = await caseDispatches(user.id, card.overview.id);
  const jobs = await caseReminderJobs(user.id, card.overview.id);
  // Nothing to offer when the reader may not generate on this case (U01).
  const generation = await documentButtons(user.id, card.overview.id, env.APP_ENV);
  // The newest reminder version is the current one; older ones are superseded and cannot be sent.
  const reminder = card.documents.filter((d) => d.source === "version" && d.name === "reminder").at(-1);
  // Only the newest attorney-issued pre-suit letter is sent (B15); the working draft never is.
  const issuedPresuit = card.documents.filter((d) => d.source === "version" && d.name === "presuit-issued").at(-1);
  const originals = card.documents.filter((d) => d.source === "version" && d.share === "ORIGINAL");
  const numbers = await invoiceNumbers(card.documents.map((d) => d.id));
  const label = (id: string, docType: string, version: number) => documentLabel(dict, locale, { docType, version }, numbers.get(id));
  return (
    <CardShell locale={locale} dict={dict} card={card} tab="documents">
      <div className="flex flex-col gap-6">
        {uploadKey ? (
          <Card className={uploadKey === "UPLOADED" ? "border-signal-green" : "border-signal"}>
            <p className="text-sm" role="status">
              {t(dict, `panel.card.documents.upload.result.${uploadKey}`, {}, locale)}
            </p>
          </Card>
        ) : null}
        {redactKey ? (
          <Card className={redactKey === "REDACTED" ? "border-signal-green" : "border-signal"}>
            <p className="text-sm" role="status">
              {t(dict, `panel.card.documents.redact.result.${redactKey}`, {}, locale)}
            </p>
          </Card>
        ) : null}
        {card.documents.length === 0 ? (
          <p className="py-3 text-sm text-ink/70">{t(dict, "panel.card.documents.empty", {}, locale)}</p>
        ) : (
          <div className="overflow-x-auto">
            <Table>
              <thead>
                <tr>
                  <th>{t(dict, "panel.card.documents.name", {}, locale)}</th>
                  <th>{t(dict, "panel.card.documents.source", {}, locale)}</th>
                  <th>{t(dict, "panel.card.documents.createdAt", {}, locale)}</th>
                </tr>
              </thead>
              <tbody>
                {card.documents.map((d) => (
                  <tr key={d.id}>
                    <td>
                      {d.source === "generated" ? (
                        t(dict, `panel.card.documents.type.${d.name}`, {}, locale)
                      ) : d.source === "version" ? (
                        <a href={`/api/doc/${d.id}`} className="hover:text-accent">
                          {label(d.id, d.name, d.version)}
                          {d.share && d.share !== "ORIGINAL" ? ` · ${t(dict, `panel.card.documents.share.${d.share}`, {}, locale)}` : null}
                          {d.issued ? ` · ${t(dict, "panel.card.attorney.status.ISSUED", {}, locale)}` : null}
                        </a>
                      ) : (
                        `${d.name} (${t(dict, `wizard.step3.kind.${d.kind}`, {}, locale)})`
                      )}
                    </td>
                    <td>{t(dict, `panel.card.documents.${d.source}`, {}, locale)}</td>
                    <td className="font-mono">{fmtDate(d.createdAt, locale)}</td>
                  </tr>
                ))}
              </tbody>
            </Table>
          </div>
        )}
        {generation.ok ? (
          <section className="flex flex-col gap-3 border-t border-rule pt-6">
            {generateKey ? (
              <Card className={generateKey === "GENERATED" ? "border-signal-green" : "border-signal"}>
                <p className="text-sm" role="status">
                  {t(dict, `panel.card.documents.generate.result.${generateKey}`, {}, locale)}
                </p>
              </Card>
            ) : null}
            <GenerateDocuments locale={locale} dict={dict} caseId={card.overview.id} buttons={generation.buttons} />
          </section>
        ) : null}
        <section className="flex flex-col gap-3 border-t border-rule pt-6">
          <h2 className="font-display text-xl font-medium">{t(dict, "panel.card.documents.send.title", {}, locale)}</h2>
          {sendKey ? (
            <Card className={sendKey === "SENT" ? "border-signal-green" : "border-signal"}>
              <p className="text-sm" role="status">
                {t(dict, `panel.card.documents.send.result.${sendKey}`, {}, locale)}
              </p>
            </Card>
          ) : null}
          {reminder ? (
            <form action={sendReminderAction} className="flex flex-col gap-3">
              <input type="hidden" name="locale" value={locale} />
              <input type="hidden" name="caseId" value={card.overview.id} />
              <input type="hidden" name="versionId" value={reminder.id} />
              <input type="hidden" name="idempotencyKey" value={randomUUID()} />
              <p className="max-w-2xl text-sm text-ink/70">{t(dict, "panel.card.documents.send.note", {}, locale)}</p>
              <button type="submit" className={BUTTON}>
                <span>{t(dict, "panel.card.documents.send.submit", {}, locale)}</span>
                <span aria-hidden>→</span>
              </button>
            </form>
          ) : (
            <p className="text-sm text-ink/70">{t(dict, "panel.card.documents.send.none", {}, locale)}</p>
          )}
          {presuitKey ? (
            <Card className={presuitKey === "SENT" ? "border-signal-green" : "border-signal"}>
              <p className="text-sm" role="status">
                {t(dict, `panel.card.documents.presuit.result.${presuitKey}`, {}, locale)}
              </p>
            </Card>
          ) : null}
          {issuedPresuit ? (
            <form action={sendPresuitAction} className="flex flex-col gap-3">
              <input type="hidden" name="locale" value={locale} />
              <input type="hidden" name="caseId" value={card.overview.id} />
              <input type="hidden" name="versionId" value={issuedPresuit.id} />
              <input type="hidden" name="idempotencyKey" value={randomUUID()} />
              <p className="max-w-2xl text-sm text-ink/70">{t(dict, "panel.card.documents.presuit.note", {}, locale)}</p>
              <button type="submit" className={BUTTON}>
                <span>{t(dict, "panel.card.documents.presuit.submit", {}, locale)}</span>
                <span aria-hidden>→</span>
              </button>
            </form>
          ) : null}
          {dispatches.length > 0 ? (
            <div className="overflow-x-auto">
              <Table>
                <thead>
                  <tr>
                    <th>{t(dict, "panel.card.documents.send.at", {}, locale)}</th>
                    <th>{t(dict, "panel.card.documents.name", {}, locale)}</th>
                    <th>{t(dict, "panel.card.documents.send.recipient", {}, locale)}</th>
                    <th>{t(dict, "panel.card.documents.send.status", {}, locale)}</th>
                  </tr>
                </thead>
                <tbody>
                  {dispatches.map((d) => (
                    <tr key={d.id}>
                      <td className="font-mono">{fmtDate(d.at, locale)}</td>
                      <td>
                        {label(d.documentVersion.id, d.documentVersion.docType, d.documentVersion.version)}
                        {d.earliestFiling ? (
                          <p className="text-sm">{t(dict, "panel.card.documents.send.earliestFiling", { date: fmtDate(new Date(`${d.earliestFiling}T12:00:00Z`), locale) }, locale)}</p>
                        ) : null}
                        {d.gdprNoticeId ? (
                          <p className="text-sm" data-gdpr-notice>{t(dict, "panel.card.documents.send.gdprNotice", {}, locale)}</p>
                        ) : null}
                      </td>
                      <td>{d.recipient}</td>
                      <td>{t(dict, `panel.card.documents.send.statusLabel.${d.status}`, {}, locale)}</td>
                    </tr>
                  ))}
                </tbody>
              </Table>
            </div>
          ) : null}
        </section>
        <section className="flex flex-col gap-3 border-t border-rule pt-6">
          <h2 className="font-display text-xl font-medium">{t(dict, "panel.card.documents.auto.title", {}, locale)}</h2>
          {autoKey ? (
            <Card className={autoKey === "ACTIVATED" || autoKey === "RESUMED" ? "border-signal-green" : "border-signal"}>
              <p className="text-sm" role="status">
                {t(dict, `panel.card.documents.auto.result.${autoKey}`, {}, locale)}
              </p>
            </Card>
          ) : null}
          <p className="max-w-2xl text-sm text-ink/70">{t(dict, "panel.card.documents.auto.note", {}, locale)}</p>
          {jobs.length === 0 ? (
            <form action={activateRemindersAction}>
              <input type="hidden" name="locale" value={locale} />
              <input type="hidden" name="caseId" value={card.overview.id} />
              <button type="submit" className={BUTTON}>
                <span>{t(dict, "panel.card.documents.auto.activate", {}, locale)}</span>
                <span aria-hidden>→</span>
              </button>
            </form>
          ) : (
            <div className="overflow-x-auto">
              <Table>
                <thead>
                  <tr>
                    <th>{t(dict, "panel.card.documents.auto.runAt", {}, locale)}</th>
                    <th>{t(dict, "panel.card.documents.send.status", {}, locale)}</th>
                  </tr>
                </thead>
                <tbody>
                  {jobs.map((j) => (
                    <tr key={j.id}>
                      <td className="font-mono">{fmtDate(j.runAt, locale)}</td>
                      <td>{t(dict, `panel.card.documents.auto.status.${j.status}`, {}, locale)}</td>
                    </tr>
                  ))}
                </tbody>
              </Table>
            </div>
          )}
          {card.overview.disputeState === "DISPUTED" ? (
            <form action={resumeAfterDisputeAction} className="flex flex-col gap-3">
              <input type="hidden" name="locale" value={locale} />
              <input type="hidden" name="caseId" value={card.overview.id} />
              <label className="flex flex-col gap-2 text-sm">
                {t(dict, "panel.card.documents.auto.reason", {}, locale)}
                <textarea name="reason" required maxLength={500} rows={2} className="max-w-2xl border border-ink bg-paper px-3 py-2 text-sm" />
              </label>
              <button type="submit" className={BUTTON}>
                <span>{t(dict, "panel.card.documents.auto.resume", {}, locale)}</span>
                <span aria-hidden>→</span>
              </button>
            </form>
          ) : null}
        </section>
        <form action={uploadDocumentAction} className="flex flex-col gap-3 border-t border-rule pt-6">
          <input type="hidden" name="locale" value={locale} />
          <input type="hidden" name="caseId" value={card.overview.id} />
          <h2 className="font-display text-xl font-medium">{t(dict, "panel.card.documents.upload.title", {}, locale)}</h2>
          <p className="text-sm text-ink/70">{t(dict, "panel.card.documents.upload.note", {}, locale)}</p>
          <label className="flex flex-col gap-2 text-sm">
            {t(dict, "wizard.step3.kindLabel", {}, locale)}
            <select name="docType" required className="w-fit border border-ink bg-paper px-3 py-2 text-sm">
              {UPLOAD_KINDS.map((k) => (
                <option key={k} value={k}>
                  {t(dict, `wizard.step3.kind.${k}`, {}, locale)}
                </option>
              ))}
            </select>
          </label>
          <label className="flex flex-col gap-2 text-sm">
            {t(dict, "panel.card.documents.upload.file", {}, locale)}
            <input type="file" name="file" required accept="application/pdf,image/png,image/jpeg" className="text-sm" />
          </label>
          <button type="submit" className={BUTTON}>
            <span>{t(dict, "panel.card.documents.upload.submit", {}, locale)}</span>
            <span aria-hidden>→</span>
          </button>
        </form>
        <form action={uploadRedactedAction} className="flex flex-col gap-3 border-t border-rule pt-6">
          <input type="hidden" name="locale" value={locale} />
          <input type="hidden" name="caseId" value={card.overview.id} />
          <h2 className="font-display text-xl font-medium">{t(dict, "panel.card.documents.redact.title", {}, locale)}</h2>
          <p className="max-w-2xl text-sm text-ink/70">{t(dict, "panel.card.documents.redact.note", {}, locale)}</p>
          {originals.length === 0 ? (
            <p className="text-sm text-ink/70">{t(dict, "panel.card.documents.redact.none", {}, locale)}</p>
          ) : (
            <>
              <label className="flex flex-col gap-2 text-sm">
                {t(dict, "panel.card.documents.redact.source", {}, locale)}
                <select name="sourceVersionId" required className="w-fit border border-ink bg-paper px-3 py-2 text-sm">
                  {originals.map((d) => (
                    <option key={d.id} value={d.id}>
                      {d.source === "version" ? label(d.id, d.name, d.version) : null}
                    </option>
                  ))}
                </select>
              </label>
              <label className="flex flex-col gap-2 text-sm">
                {t(dict, "panel.card.documents.redact.file", {}, locale)}
                <input type="file" name="file" required accept="application/pdf" className="text-sm" />
              </label>
              <button type="submit" className={BUTTON}>
                <span>{t(dict, "panel.card.documents.redact.submit", {}, locale)}</span>
                <span aria-hidden>→</span>
              </button>
            </>
          )}
        </form>
      </div>
    </CardShell>
  );
}
