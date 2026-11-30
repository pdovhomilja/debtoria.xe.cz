import { execFile } from "node:child_process";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

// Redaction flattener (spec §8, A14): every page of a PDF becomes a JPEG (poppler's pdftoppm, in the
// Docker image), and the JPEGs are wrapped in a new PDF written here. The output has no text layer
// (hidden, white or OCR text is gone with it), no fonts, no Info dictionary and no XMP: nothing of the
// input survives except the pixels of its pages. Same in every environment.

const DPI = 150;
const run = promisify(execFile);

// Bounds on one conversion, checked with pdfinfo before anything is rendered: a small file can still
// declare thousands of pages or a page metres wide. A2 (1191 × 1684 pt) renders to at most 2481 × 3508 px.
export const MAX_PAGES = 50;
const MAX_PAGE_PT = 1684;
// Conversions run inside the request; at most this many at once, the rest wait their turn.
const MAX_CONCURRENT = 2;
let running = 0;
const waiting: (() => void)[] = [];

export async function flattenPdf(pdf: Buffer): Promise<Buffer> {
  if (running >= MAX_CONCURRENT) await new Promise<void>((resolve) => waiting.push(resolve));
  running++;
  try {
    return await flatten(pdf);
  } finally {
    running--;
    waiting.shift()?.();
  }
}

async function flatten(pdf: Buffer): Promise<Buffer> {
  const dir = await mkdtemp(join(tmpdir(), "flatten-"));
  try {
    const input = join(dir, "in.pdf");
    await writeFile(input, pdf);
    const { stdout: info } = await run("pdfinfo", [input], { timeout: 30_000 });
    const count = Number(/^Pages:\s+(\d+)$/m.exec(info)?.[1]);
    if (!(count >= 1)) throw new Error("flatten: no pages");
    if (count > MAX_PAGES) throw new Error("flatten: too many pages");
    const { stdout: sizes } = await run("pdfinfo", ["-f", "1", "-l", String(count), input], { timeout: 30_000 });
    for (const [, w, h] of sizes.matchAll(/^Page\s+\d+ size:\s+([\d.]+) x ([\d.]+) pts/gm)) {
      if (Number(w) > MAX_PAGE_PT || Number(h) > MAX_PAGE_PT) throw new Error("flatten: page too large");
    }
    await run("pdftoppm", ["-jpeg", "-r", String(DPI), "-l", String(MAX_PAGES), input, join(dir, "page")], { timeout: 120_000 });
    const pages = (await readdir(dir)).filter((f) => f.startsWith("page-")).sort((a, b) => pageNo(a) - pageNo(b));
    if (pages.length === 0) throw new Error("flatten: no pages");
    return imagesToPdf(await Promise.all(pages.map((f) => readFile(join(dir, f)))));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const pageNo = (f: string) => Number(f.slice(5, f.lastIndexOf(".")));

// Width, height and colour components from a JPEG's SOFn segment.
function jpegSize(jpg: Buffer): { w: number; h: number; comps: number } {
  let i = 2;
  while (i < jpg.length) {
    const marker = jpg[i + 1];
    const len = jpg.readUInt16BE(i + 2);
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      return { h: jpg.readUInt16BE(i + 5), w: jpg.readUInt16BE(i + 7), comps: jpg[i + 9] };
    }
    i += 2 + len;
  }
  throw new Error("flatten: bad jpeg");
}

// A minimal PDF: catalog, pages, and per page one image XObject drawn over the whole MediaBox.
function imagesToPdf(jpgs: Buffer[]): Buffer {
  const objs: Buffer[] = [];
  const kids: string[] = [];
  jpgs.forEach((jpg, n) => {
    const { w, h, comps } = jpegSize(jpg);
    const pw = ((w * 72) / DPI).toFixed(2);
    const ph = ((h * 72) / DPI).toFixed(2);
    const page = 3 + n * 3;
    kids.push(`${page} 0 R`);
    const draw = `q ${pw} 0 0 ${ph} 0 0 cm /Im0 Do Q`;
    objs[page - 1] = Buffer.from(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${pw} ${ph}] /Resources << /XObject << /Im0 ${page + 1} 0 R >> >> /Contents ${page + 2} 0 R >>`);
    objs[page] = Buffer.concat([
      Buffer.from(`<< /Type /XObject /Subtype /Image /Width ${w} /Height ${h} /ColorSpace /${comps === 1 ? "DeviceGray" : "DeviceRGB"} /BitsPerComponent 8 /Filter /DCTDecode /Length ${jpg.length} >>\nstream\n`),
      jpg,
      Buffer.from("\nendstream"),
    ]);
    objs[page + 1] = Buffer.from(`<< /Length ${draw.length} >>\nstream\n${draw}\nendstream`);
  });
  objs[0] = Buffer.from("<< /Type /Catalog /Pages 2 0 R >>");
  objs[1] = Buffer.from(`<< /Type /Pages /Kids [${kids.join(" ")}] /Count ${jpgs.length} >>`);

  const parts: Buffer[] = [Buffer.from("%PDF-1.4\n")];
  let size = parts[0].length;
  const offsets = objs.map((o, i) => {
    const at = size;
    const chunk = Buffer.concat([Buffer.from(`${i + 1} 0 obj\n`), o, Buffer.from("\nendobj\n")]);
    parts.push(chunk);
    size += chunk.length;
    return at;
  });
  const xref = [`xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`, ...offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`)].join("");
  parts.push(Buffer.from(`${xref}trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${size}\n%%EOF\n`));
  return Buffer.concat(parts);
}
