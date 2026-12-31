import { describe, expect, it } from "vitest";
import { type NewAccountFacts, newAccountProblem } from "./new-account";

const LIMITS = { companyOrders: 10, waitingOrders: 3, recipientOrders: 5 };
const facts = (over: Partial<NewAccountFacts> = {}): NewAccountFacts => ({
  approved: false,
  delivered: false,
  recent: 0,
  waiting: 0,
  toRecipient: 0,
  ...over,
});
const company = { company: true, cod: false };
const person = { company: false, cod: false };

describe("SEC3 R104, CMD-06: what an account not known yet may order", () => {
  it("lets a first order through", () => {
    expect(newAccountProblem(company, facts(), LIMITS)).toBeNull();
    expect(newAccountProblem(person, facts(), LIMITS)).toBeNull();
  });

  it("refuses the COD of a company without an approved contract, before any cap", () => {
    expect(
      newAccountProblem({ company: true, cod: true }, facts({ recent: 10, waiting: 3 }), LIMITS),
    ).toEqual({ name: "parcel.cod_millimes", reason: "contractRequired" });
  });

  it("refuses nothing to a company with an approved contract", () => {
    const busy = facts({ approved: true, recent: 500, waiting: 200, toRecipient: 90 });
    expect(newAccountProblem({ company: true, cod: true }, busy, LIMITS)).toBeNull();
  });

  it("stops a company at its orders of the day, never a private customer", () => {
    const at = (recent: number) => facts({ recent, delivered: true });
    expect(newAccountProblem(company, at(9), LIMITS)).toBeNull();
    expect(newAccountProblem(company, at(10), LIMITS)).toEqual({
      name: "account",
      reason: "contractRequired",
    });
    expect(newAccountProblem(person, at(10), LIMITS)).toBeNull();
  });

  it.each([company, person])(
    "stops the orders that wait for a confirmation until a first delivery %o",
    (who) => {
      expect(newAccountProblem(who, facts({ waiting: 2 }), LIMITS)).toBeNull();
      expect(newAccountProblem(who, facts({ waiting: 3 }), LIMITS)).toEqual({
        name: "account",
        reason: "tooManyUnconfirmed",
      });
      expect(newAccountProblem(who, facts({ waiting: 9, delivered: true }), LIMITS)).toBeNull();
    },
  );

  it.each([company, person])(
    "stops the orders of a day to one phone, delivery or not %o",
    (who) => {
      const at = (toRecipient: number) => facts({ toRecipient, delivered: true });
      expect(newAccountProblem(who, at(4), LIMITS)).toBeNull();
      expect(newAccountProblem(who, at(5), LIMITS)).toEqual({
        name: "recipient.phone",
        reason: "tooManyToRecipient",
      });
    },
  );
});
