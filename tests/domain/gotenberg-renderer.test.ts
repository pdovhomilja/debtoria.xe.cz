import { describe, expect, it } from "vitest";
import { GotenbergRenderer } from "@/lib/providers/gotenberg-renderer";

// Gotenberg is the outside boundary: a fake fetch records the request and answers like the service.
function fakeGotenberg(status = 200) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetch = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return new Response(status === 200 ? Buffer.from("%PDF-1.7 fake") : "boom", { status });
  }) as unknown as typeof globalThis.fetch;
  return { calls, fetch };
}

describe("GotenbergRenderer (B07)", () => {
  it("posts the page as index.html to the Chromium HTML route and returns the PDF", async () => {
    const g = fakeGotenberg();
    const renderer = new GotenbergRenderer({ url: "http://gotenberg:3000/", fetch: g.fetch });

    const out = await renderer.render("<p>Výpis CZ-2026-000001</p>");

    expect(out).toEqual({ content: Buffer.from("%PDF-1.7 fake"), contentType: "application/pdf", ext: "pdf" });
    expect(g.calls).toHaveLength(1);
    expect(g.calls[0].url).toBe("http://gotenberg:3000/forms/chromium/convert/html");
    expect(g.calls[0].init.method).toBe("POST");
    const file = (g.calls[0].init.body as FormData).get("files") as File;
    expect(file.name).toBe("index.html");
    expect(await file.text()).toBe("<p>Výpis CZ-2026-000001</p>");
  });

  it("an error answer throws, so no document version is stored", async () => {
    const g = fakeGotenberg(503);
    const renderer = new GotenbergRenderer({ url: "http://gotenberg:3000", fetch: g.fetch });

    await expect(renderer.render("<p>x</p>")).rejects.toThrow(/Gotenberg: HTTP 503/);
  });

  it("a Gotenberg that never answers is aborted after the timeout, so no request hangs forever", async () => {
    const hanging = ((_url: string, init: RequestInit) =>
      new Promise((_, reject) => init.signal!.addEventListener("abort", () => reject(init.signal!.reason)))) as unknown as typeof fetch;
    const renderer = new GotenbergRenderer({ url: "http://gotenberg:3000", fetch: hanging, timeoutMs: 50 });

    await expect(renderer.render("<p>x</p>")).rejects.toThrow(/timed out|aborted/i);
  });
});
