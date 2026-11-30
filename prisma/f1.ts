// F1: the synthetic copy of the BMW case (spec §3.10). Same structure (four invoices of 100 000 Kč,
// due 2026-06-29, 07-27, 08-31, 09-28, ordered orally), invented debtor, IČ and invoice numbers.
// Used by prisma/seed.ts and the integration tests; never real people or IDs.
export const F1 = {
  debtor: {
    type: "COMPANY" as const,
    name: "Modrá Kotva Logistik s.r.o.",
    countryCode: "CZ" as const,
    vatId: "CZ99000001",
    address: { street: "Smyšlená 12", city: "Kotvice", zip: "999 01" },
  },
  debtorKind: "BUSINESS" as const,
  invoices: [
    { sourceId: "F1-2026-0601", principal: "100000.00", issueDate: "2026-06-15", dueDate: "2026-06-29", description: "Dodávka dle ústní objednávky (červen)" },
    { sourceId: "F1-2026-0702", principal: "100000.00", issueDate: "2026-07-13", dueDate: "2026-07-27", description: "Dodávka dle ústní objednávky (červenec)" },
    { sourceId: "F1-2026-0803", principal: "100000.00", issueDate: "2026-08-17", dueDate: "2026-08-31", description: "Dodávka dle ústní objednávky (srpen)" },
    { sourceId: "F1-2026-0904", principal: "100000.00", issueDate: "2026-09-14", dueDate: "2026-09-28", description: "Dodávka dle ústní objednávky (září)" },
  ],
};

// A minimal one-page PDF standing in for an invoice scan (text only, no real data).
export function syntheticInvoicePdf(sourceId: string): Buffer {
  const stream = `BT /F1 14 Tf 72 770 Td (Faktura ${sourceId} - synteticka, F1) Tj ET`;
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  let out = "%PDF-1.4\n";
  const offsets: number[] = [];
  objects.forEach((o, i) => {
    offsets.push(out.length);
    out += `${i + 1} 0 obj\n${o}\nendobj\n`;
  });
  const xref = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  out += offsets.map((n) => `${String(n).padStart(10, "0")} 00000 n \n`).join("");
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, "latin1");
}
