import { describe, expect, it } from "vitest";
import { isIban, spayd, variableSymbol } from "@/lib/domain/spayd";

// QR Platba (SPAYD 1.0, Česká bankovní asociace): the example payment from the standard.
describe("spayd", () => {
  it("builds the standard's example payment", () => {
    expect(spayd({ iban: "CZ5855000000001265098001", amount: 48050, currency: "CZK", vs: "1234567890", message: "PLATBA ZA ZBOZI" })).toBe(
      "SPD*1.0*ACC:CZ5855000000001265098001*AM:480.50*CC:CZK*MSG:PLATBA ZA ZBOZI*X-VS:1234567890",
    );
  });

  it("normalises the IBAN, leaves out an empty VS and escapes * in the message", () => {
    expect(spayd({ iban: "cz58 5500 0000 0012 6509 8001", amount: 35000000, currency: "CZK", vs: null, message: "A*B" })).toBe(
      "SPD*1.0*ACC:CZ5855000000001265098001*AM:350000.00*CC:CZK*MSG:A%2AB",
    );
  });

  it("cuts the message to 60 characters", () => {
    const out = spayd({ iban: "CZ5855000000001265098001", amount: 1, currency: "CZK", vs: null, message: "x".repeat(80) });
    expect(out).toBe(`SPD*1.0*ACC:CZ5855000000001265098001*AM:0.01*CC:CZK*MSG:${"x".repeat(60)}`);
  });
});

describe("variableSymbol", () => {
  it("is the year and number of the case reference", () => {
    expect(variableSymbol("CZ-2026-000123")).toBe("2026000123");
  });
  it("keeps the last 10 digits and is null without digits", () => {
    expect(variableSymbol("CZ-12345-678901")).toBe("2345678901");
    expect(variableSymbol("CZ-ABC")).toBeNull();
  });
});

describe("isIban", () => {
  it("checks the mod-97 check digits", () => {
    expect(isIban("CZ5855000000001265098001")).toBe(true);
    expect(isIban("CZ65 0800 0000 1920 0014 5399")).toBe(true);
    expect(isIban("CZ5955000000001265098001")).toBe(false);
    expect(isIban("123/0800")).toBe(false);
  });
});
