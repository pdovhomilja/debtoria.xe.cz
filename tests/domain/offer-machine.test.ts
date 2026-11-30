import { describe, expect, it } from "vitest";
import { assertOfferTransition, OfferTransitionError, offerTransitions } from "@/lib/domain/offer-machine";

describe("offer-machine (spec §6: DRAFT → PUBLISHED → CLOSED)", () => {
  it("allows publishing a draft and closing a draft or a published offer", () => {
    expect(() => assertOfferTransition("DRAFT", "PUBLISHED")).not.toThrow();
    expect(() => assertOfferTransition("PUBLISHED", "CLOSED")).not.toThrow();
    expect(() => assertOfferTransition("DRAFT", "CLOSED")).not.toThrow();
  });

  it("never reopens or republishes: CLOSED is terminal and PUBLISHED cannot go back to DRAFT", () => {
    expect(offerTransitions.CLOSED).toEqual([]);
    expect(() => assertOfferTransition("CLOSED", "PUBLISHED")).toThrow(OfferTransitionError);
    expect(() => assertOfferTransition("PUBLISHED", "DRAFT")).toThrow(OfferTransitionError);
    expect(() => assertOfferTransition("PUBLISHED", "PUBLISHED")).toThrow(OfferTransitionError);
  });

  it("carries from/to on the error", () => {
    const err = (() => {
      try {
        assertOfferTransition("CLOSED", "PUBLISHED");
      } catch (e) {
        return e as OfferTransitionError;
      }
    })();
    expect(err).toMatchObject({ from: "CLOSED", to: "PUBLISHED" });
  });
});
