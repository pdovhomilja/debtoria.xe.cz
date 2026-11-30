import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";
import { locales, defaultLocale, isLocale, matchLocale } from "@/lib/i18n/locales";

const PROTECTED_PREFIXES = ["/app", "/panel", "/agency", "/admin", "/attorney"];

// Per-address limits (E06): the public token pages (QR check, debtor portal) and login attempts.
// Fixed one-minute window held in this process's memory: one app container (Coolify), so one counter.
// The address is the one Traefik saw (X-Real-IP, else the last X-Forwarded-For hop).
const WINDOW_MS = 60_000;
const LIMITS = [
  { bucket: "q", limit: 30, matches: (path: string) => path.startsWith("/q/") },
  { bucket: "d", limit: 30, matches: (path: string) => path.startsWith("/d/") },
  { bucket: "login", limit: 10, matches: (path: string, method: string) => method === "POST" && (path === "/login" || path.startsWith("/login/")) },
];
const hits = new Map<string, { count: number; resetAt: number }>();

function rateLimited(request: NextRequest, path: string): NextResponse | null {
  const rule = LIMITS.find((l) => l.matches(path, request.method));
  if (!rule) return null;
  const ip = request.headers.get("x-real-ip") ?? request.headers.get("x-forwarded-for")?.split(",").pop()?.trim() ?? "unknown";
  const now = Date.now();
  if (hits.size > 10_000) for (const [k, v] of hits) if (v.resetAt <= now) hits.delete(k);
  const key = `${rule.bucket}:${ip}`;
  const seen = hits.get(key);
  const entry = seen && seen.resetAt > now ? { count: seen.count + 1, resetAt: seen.resetAt } : { count: 1, resetAt: now + WINDOW_MS };
  hits.set(key, entry);
  if (entry.count <= rule.limit) return null;
  return new NextResponse("Too Many Requests", { status: 429, headers: { "Retry-After": String(Math.ceil((entry.resetAt - now) / 1000)) } });
}

export function proxy(request: NextRequest) {
  const { pathname } = request.nextUrl;

  const first = pathname.split("/")[1];
  const limited = rateLimited(request, isLocale(first) ? pathname.slice(first.length + 1) || "/" : pathname);
  if (limited) return limited;

  const pathnameHasLocale = locales.some(
    (locale) => pathname === `/${locale}` || pathname.startsWith(`/${locale}/`),
  );

  if (!pathnameHasLocale) {
    const locale = matchLocale(request.headers.get("accept-language"));
    const url = request.nextUrl.clone();
    url.pathname = `/${locale}${pathname}`;
    return NextResponse.redirect(url);
  }

  const segments = pathname.split("/").filter(Boolean);
  const locale = isLocale(segments[0]) ? segments[0] : defaultLocale;
  const rest = "/" + segments.slice(1).join("/");

  const isProtected = PROTECTED_PREFIXES.some(
    (prefix) => rest === prefix || rest.startsWith(`${prefix}/`),
  );

  if (isProtected && !request.cookies.get("session")) {
    const url = request.nextUrl.clone();
    url.pathname = `/${locale}/login`;
    return NextResponse.redirect(url);
  }

  return NextResponse.next();
}

export const config = {
  matcher: ["/((?!_next|api|.*\\..*).*)"],
};
