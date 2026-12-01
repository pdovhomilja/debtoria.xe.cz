export type TemplateLanguage = "CS" | "SK" | "EN";

const localeTag: Record<TemplateLanguage, string> = {
  CS: "cs-CZ",
  SK: "sk-SK",
  EN: "en-US",
};

// Formats a decimal-string amount as currency for the given template language.
export function formatMoney(amount: string, currency: string, lang: TemplateLanguage): string {
  return new Intl.NumberFormat(localeTag[lang], { style: "currency", currency }).format(Number(amount));
}

// Formats a decimal-string amount as a plain number (no currency symbol) for the given language.
export function formatNumber(amount: string, lang: TemplateLanguage): string {
  return new Intl.NumberFormat(localeTag[lang], { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(
    Number(amount),
  );
}

export function formatDate(d: Date, lang: TemplateLanguage): string {
  return new Intl.DateTimeFormat(localeTag[lang], { dateStyle: "medium" }).format(d);
}

// The Debtoria brand in generated documents (U03). Colours mirror tokens.css (a test keeps them equal):
// the documents are standalone HTML/PDF and cannot load the app's stylesheet.
export const BRAND = {
  name: "Debtoria",
  colors: { ink: "#000000", accent: "#1657e8", navy: "#021e5f", rule: "#d9d9d9", warm: "#efeeeb" },
} as const;

const bannerText: Record<TemplateLanguage, string> = {
  CS: "NÁVRH DOKUMENTU — podléhá schválení právním poradcem",
  SK: "NÁVRH DOKUMENTU — podlieha schváleniu právnym poradcom",
  EN: "DRAFT DOCUMENT — subject to legal counsel approval",
};

const generatedAtLabel: Record<TemplateLanguage, string> = {
  CS: "Vygenerováno",
  SK: "Vygenerované",
  EN: "Generated at",
};

const docIdLabel: Record<TemplateLanguage, string> = {
  CS: "ID dokumentu",
  SK: "ID dokumentu",
  EN: "Document ID",
};

// The labels of a document generated from a registry template (spec §11, B06). CS only, like the templates.
// ids: the footer names the template and document ids. Only a working draft carries them (spec §11); a
// notice the debtor reads (the reminder) shows the template version and the QR only (U10).
export type LayoutFrame = { banners: string[]; watermark: string | null; meta: string; ids: boolean };

const STATUS_LABEL = { PLACEHOLDER: "zkušební vzor", ATTORNEY_APPROVED: "schváleno advokátem" } as const;

export function templateFrame(t: {
  id: string;
  version: number;
  kind: "WORKING_DRAFT" | "NOTICE" | "CONTRACT" | "STATEMENT";
  status: keyof typeof STATUS_LABEL;
}): LayoutFrame {
  const draft = t.kind === "WORKING_DRAFT";
  return {
    banners: [
      ...(draft ? ["Pracovní návrh – vydává advokát. Tento text není právním výstupem advokáta. Neodesílat, nepodávat."] : []),
      ...(t.status === "PLACEHOLDER" ? ["ZKUŠEBNÍ VZOR"] : []),
    ],
    watermark: draft ? "PRACOVNÍ NÁVRH" : null,
    meta: draft ? `Šablona ${t.id}, verze ${t.version}, ${STATUS_LABEL[t.status]}` : `Šablona verze ${t.version}, ${STATUS_LABEL[t.status]}`,
    ids: draft,
  };
}

// Shared HTML shell for all generated legal documents. Embeds a prominent
// draft banner and a minimal print-oriented (A4-ish) stylesheet. qrSvg: the document version's QR
// (documentQrSvg), inline in the footer. frame: a registry template's labels replace the draft banner.
export function renderLayout(title: string, bodyHtml: string, lang: TemplateLanguage, qrSvg?: string, frame?: LayoutFrame): string {
  const banners = frame ? frame.banners : [bannerText[lang]];

  return `<!doctype html>
<html lang="${lang.toLowerCase()}">
<head>
<meta charset="utf-8" />
<title>${title}</title>
<style>
  @page { size: A4; margin: 2.5cm; }
  body {
    font-family: Georgia, "Times New Roman", serif;
    max-width: 21cm;
    margin: 0 auto;
    padding: 2.5cm;
    color: ${BRAND.colors.ink};
    line-height: 1.5;
  }
  header.doc-header {
    display: flex;
    justify-content: space-between;
    align-items: baseline;
    border-bottom: 2px solid ${BRAND.colors.navy};
    padding-bottom: 0.5em;
    margin-bottom: 1em;
  }
  header.doc-header .wordmark {
    font-weight: bold;
    font-size: 1.1em;
    letter-spacing: 0.02em;
    color: ${BRAND.colors.accent};
  }
  .draft-banner {
    background: #fff3cd;
    border: 2px solid #b8860b;
    color: #6b4e00;
    font-weight: bold;
    text-align: center;
    padding: 0.6em 1em;
    margin-bottom: 1.5em;
    text-transform: uppercase;
    letter-spacing: 0.02em;
  }
  h1 { font-size: 1.4em; }
  h2 { font-size: 1.1em; margin-top: 1.5em; }
  table { border-collapse: collapse; width: 100%; margin: 1em 0; }
  table th, table td { border: 1px solid ${BRAND.colors.rule}; padding: 0.4em 0.6em; text-align: left; }
  table th { background: ${BRAND.colors.warm}; }
  .signature-block { margin-top: 2em; display: flex; gap: 2em; flex-wrap: wrap; }
  .signature-block .signer { flex: 1; min-width: 12em; border-top: 1px solid ${BRAND.colors.ink}; padding-top: 0.3em; }
  footer.doc-footer {
    margin-top: 2em;
    padding-top: 0.5em;
    border-top: 1px solid ${BRAND.colors.rule};
    font-size: 0.8em;
    color: #555;
    display: flex;
    justify-content: space-between;
  }
  footer.doc-footer .doc-qr svg { width: 2.5cm; height: 2.5cm; }
  .watermark {
    position: fixed;
    top: 45%;
    left: 0;
    right: 0;
    text-align: center;
    font-size: 4em;
    font-weight: bold;
    color: rgba(184, 134, 11, 0.15);
    transform: rotate(-30deg);
    pointer-events: none;
  }
</style>
</head>
<body>
<header class="doc-header">
  <span class="wordmark">${BRAND.name}</span>
</header>
${frame?.watermark ? `<div class="watermark">${frame.watermark}</div>\n` : ""}${banners.map((b) => `<div class="draft-banner">${b}</div>\n`).join("")}${bodyHtml}
<footer class="doc-footer">
  <span>${generatedAtLabel[lang]}: <span class="generated-at">{{GENERATED_AT}}</span></span>
${!frame || frame.ids ? `  <span>${docIdLabel[lang]}: <span class="doc-id">{{DOCUMENT_ID}}</span></span>\n` : ""}${frame ? `  <span class="doc-template">${frame.meta}</span>\n` : ""}${qrSvg ? `  <span class="doc-qr">${qrSvg}</span>\n` : ""}</footer>
</body>
</html>`;
}
