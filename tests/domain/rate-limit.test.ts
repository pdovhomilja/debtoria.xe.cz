import { afterEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { proxy } from "@/proxy";

// E06: per-IP limits on the public token pages and on login, enforced in proxy.ts.
const hit = (path: string, ip: string, method = "GET") =>
  proxy(new NextRequest(`https://debtoria.test${path}`, { method, headers: { "x-real-ip": ip } }));

const statuses = (path: string, ip: string, times: number, method = "GET") => Array.from({ length: times }, () => hit(path, ip, method).status);

afterEach(() => {
  vi.useRealTimers();
});

describe("rate limits (E06)", () => {
  it("50 rapid /q hits from one address → the first 30 pass, the rest get 429 with Retry-After", () => {
    const s = statuses("/cs/q/some-token", "198.51.100.1", 50);
    expect(s.filter((x) => x !== 429)).toHaveLength(30);
    expect(s.slice(30).every((x) => x === 429)).toBe(true);
    const r = hit("/cs/q/other-token", "198.51.100.1");
    expect(r.status).toBe(429);
    expect(Number(r.headers.get("retry-after"))).toBeGreaterThan(0);
  });

  it("another address is not affected", () => {
    statuses("/cs/q/t", "198.51.100.2", 50);
    expect(hit("/cs/q/t", "198.51.100.3").status).not.toBe(429);
  });

  it("the debtor page /d/* has the same limit, counted apart from /q", () => {
    statuses("/cs/q/t", "198.51.100.4", 50);
    const s = statuses("/cs/d/t", "198.51.100.4", 31, "POST");
    expect(s.slice(0, 30).every((x) => x !== 429)).toBe(true);
    expect(s[30]).toBe(429);
  });

  it("a path without the locale counts too", () => {
    statuses("/q/t", "198.51.100.5", 30);
    expect(hit("/cs/q/t", "198.51.100.5").status).toBe(429);
  });

  it("login: 10 POSTs a minute per address; GETs of the login page are not limited", () => {
    expect(statuses("/cs/login", "198.51.100.6", 50).every((x) => x !== 429)).toBe(true);
    const s = statuses("/cs/login", "198.51.100.6", 11, "POST");
    expect(s.slice(0, 10).every((x) => x !== 429)).toBe(true);
    expect(s[10]).toBe(429);
    expect(hit("/cs/login/mfa", "198.51.100.6", "POST").status).toBe(429);
  });

  it("the window resets after a minute", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-30T12:00:00Z"));
    statuses("/cs/q/t", "198.51.100.7", 30);
    expect(hit("/cs/q/t", "198.51.100.7").status).toBe(429);
    vi.setSystemTime(new Date("2026-11-30T12:01:01Z"));
    expect(hit("/cs/q/t", "198.51.100.7").status).not.toBe(429);
  });

  it("other pages are not limited", () => {
    expect(statuses("/cs/panel", "198.51.100.8", 100).every((x) => x !== 429)).toBe(true);
  });
});
