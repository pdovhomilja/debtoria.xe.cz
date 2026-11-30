import { describe, expect, it } from "vitest";
import { detectContact, parseStructured, QUESTIONS } from "@/lib/domain/message-kinds";

describe("parseStructured: the only messages allowed before U1", () => {
  it("accepts each kind with its fixed shape", () => {
    expect(parseStructured({ type: "REQUEST_ASSESSMENT" })).toEqual({ ok: true, type: "REQUEST_ASSESSMENT", values: {} });
    expect(parseStructured({ type: "PROPOSE_TERMS", values: { price: 120000, currency: "CZK" } })).toEqual({
      ok: true,
      type: "PROPOSE_TERMS",
      values: { price: 120000, currency: "CZK" },
    });
    expect(parseStructured({ type: "PROPOSE_TERMS", values: { commissionPct: 25, currency: "CZK" } })).toMatchObject({ ok: true });
    expect(parseStructured({ type: "ACCEPT" })).toMatchObject({ ok: true, type: "ACCEPT" });
    expect(parseStructured({ type: "DECLINE" })).toMatchObject({ ok: true, type: "DECLINE" });
    expect(parseStructured({ type: "QUESTION", values: { question: QUESTIONS[0] } })).toEqual({
      ok: true,
      type: "QUESTION",
      values: { question: QUESTIONS[0] },
    });
  });

  it("refuses anything that could carry free text", () => {
    const bad = [
      { type: "CHAT", values: { text: "ahoj" } },
      { type: "QUESTION", values: { question: "Zavolejte mi na +420 777 123 456" } },
      { type: "REQUEST_ASSESSMENT", values: { note: "pepa@example.cz" } },
      { type: "PROPOSE_TERMS", values: { price: 120000, currency: "CZK", note: "www.example.cz" } },
      { type: "PROPOSE_TERMS", values: { price: "120000 Kč, volejte", currency: "CZK" } },
      { type: "PROPOSE_TERMS", values: { currency: "CZK" } },
      { type: "PROPOSE_TERMS", values: { price: -1, currency: "CZK" } },
      { type: "PROPOSE_TERMS", values: { commissionPct: 101, currency: "CZK" } },
      { type: "ACCEPT", body: "souhlasím" },
      "free text",
      null,
    ];
    for (const input of bad) expect(parseStructured(input), JSON.stringify(input)).toEqual({ ok: false, code: "INVALID_STRUCTURED" });
  });
});

describe("detectContact: raises moderation priority only", () => {
  it.each([
    "volejte +420 777 123 456",
    "tel. 777123456",
    "pište na jan.novak@example.cz",
    "IČ 12345678",
    "viz https://example.cz/x",
    "viz www.example.cz",
  ])("flags %s", (text) => expect(detectContact(text)).toBe(true));

  it.each(["Dlužník uznal dluh v březnu.", "Nabízíme 25 % z vymožené částky.", "Faktura je po splatnosti 120 dní."])("does not flag %s", (text) =>
    expect(detectContact(text)).toBe(false),
  );
});
