import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // Self-contained server bundle for the production Docker image.
  output: "standalone",
  experimental: {
    serverActions: {
      // Evidence uploads (10MB cap) are posted via Server Actions; the
      // framework default of 1MB would reject them before attachEvidence
      // ever runs. 12MB leaves headroom for multipart overhead.
      bodySizeLimit: "12mb",
    },
    // Every request (including the evidence upload Server Action) passes
    // through proxy.ts, which by default buffers only the first 10MB of the
    // request body it clones through — silently truncating anything larger
    // and corrupting the multipart body before it reaches the action. Must
    // match/exceed serverActions.bodySizeLimit above.
    proxyClientMaxBodySize: "12mb",
    // U11: forbidden() → 403 for signed-in people on admin-only pages and actions.
    authInterrupts: true,
  },
  // Security headers on every response (E06, docs/11 §4). The CSP sets only what cannot break
  // Next's inline scripts; no-referrer keeps the /q and /d token URLs from reaching other sites.
  async headers() {
    return [
      {
        source: "/:path*",
        headers: [
          { key: "Strict-Transport-Security", value: "max-age=63072000; includeSubDomains" },
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "X-Frame-Options", value: "DENY" },
          { key: "Referrer-Policy", value: "no-referrer" },
          { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=()" },
          { key: "Content-Security-Policy", value: "frame-ancestors 'none'; base-uri 'self'; object-src 'none'" },
        ],
      },
    ];
  },
};

export default nextConfig;
