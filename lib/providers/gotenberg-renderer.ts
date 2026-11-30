import type { DocumentRenderer } from "@/lib/providers/types";

// HTML → PDF through a Gotenberg container (B07, spec §8). The page is self-contained (inline CSS and
// QR SVG), so it goes up alone as index.html to the Chromium route.
export class GotenbergRenderer implements DocumentRenderer {
  private readonly url: string;
  private readonly fetch: typeof fetch;

  constructor(o: { url: string; fetch?: typeof fetch }) {
    this.url = o.url.replace(/\/+$/, "");
    this.fetch = o.fetch ?? fetch;
  }

  async render(html: string) {
    const form = new FormData();
    form.append("files", new Blob([html], { type: "text/html" }), "index.html");
    const res = await this.fetch(`${this.url}/forms/chromium/convert/html`, { method: "POST", body: form });
    if (!res.ok) throw new Error(`Gotenberg: HTTP ${res.status}`);
    return { content: Buffer.from(await res.arrayBuffer()), contentType: "application/pdf", ext: "pdf" };
  }
}
