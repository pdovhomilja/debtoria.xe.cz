import type { DocumentRenderer } from "@/lib/providers/types";

// Upper bound for one render; generateCaseDocument sizes its transaction timeout from it.
export const RENDER_TIMEOUT_MS = 30_000;

// HTML → PDF through a Gotenberg container (B07, spec §8). The page is self-contained (inline CSS and
// QR SVG), so it goes up alone as index.html to the Chromium route.
export class GotenbergRenderer implements DocumentRenderer {
  private readonly url: string;
  private readonly fetch: typeof fetch;
  private readonly timeoutMs: number;

  constructor(o: { url: string; fetch?: typeof fetch; timeoutMs?: number }) {
    this.url = o.url.replace(/\/+$/, "");
    this.fetch = o.fetch ?? fetch;
    this.timeoutMs = o.timeoutMs ?? RENDER_TIMEOUT_MS;
  }

  async render(html: string) {
    const form = new FormData();
    form.append("files", new Blob([html], { type: "text/html" }), "index.html");
    const res = await this.fetch(`${this.url}/forms/chromium/convert/html`, {
      method: "POST",
      body: form,
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (!res.ok) throw new Error(`Gotenberg: HTTP ${res.status}`);
    return { content: Buffer.from(await res.arrayBuffer()), contentType: "application/pdf", ext: "pdf" };
  }
}
