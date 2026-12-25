import { describe, it } from "vitest";
import { c, ORIGIN, schemathesis, startContractApi } from "./contract-harness.ts";

startContractApi();

describe("Schemathesis against the contract: cash, invoices and the fleet", () => {
  // GH-234 (C3): the cash routes, one run per role. An id made by Schemathesis is 404 (documented, EX17), a body that breaks the schema
  // is 400 and the rules (409, 422) depend on the state of a session, so `positive_data_acceptance` is off like for the order routes.
  // `negative_data_rejection` is off: the fixed session header means no request lacks it. `ignored_auth` is off on the bearer run (the
  // routes list the cookie OR the bearer, see contract-drivers.int.test.ts). The lists carry one session of each state, so every state's body is
  // checked against the schema. The full flow, the roles and the refusals are in cash.int.test.ts.
  it("finds no difference on the cash routes, signed in as the driver with the bearer", async () => {
    await schemathesis(
      [
        "listCashSessions",
        "getCashSession",
        "declareCashHandover",
        "confirmCashCount",
        "enterMissionCash",
      ],
      ["unsupported_method", "positive_data_acceptance", "negative_data_rejection", "ignored_auth"],
      [`Authorization: Bearer ${c.driverBearer}`],
    );
  });
  it("finds no difference on the cash routes, signed in as the cashier", async () => {
    await schemathesis(
      ["listCashSessions", "getCashSession", "countCashSession"],
      ["unsupported_method", "positive_data_acceptance", "negative_data_rejection"],
      [`Cookie: session=${c.cashierCookie}`, `Origin: ${ORIGIN}`],
    );
  });
  it("finds no difference on the cash routes, signed in as the accountant", async () => {
    await schemathesis(
      ["listCashSessions", "getCashSession", "resolveCashGap"],
      ["unsupported_method", "positive_data_acceptance", "negative_data_rejection"],
      [`Cookie: session=${c.accountantCookie}`, `Origin: ${ORIGIN}`],
    );
  });

  // INV1: the invoice routes, signed in as the accountant (who reads all). An id made by Schemathesis is 404 (documented, EX09), a cursor or a
  // date that is schema-valid but unreadable is 400, so `positive_data_acceptance` is off like for the cash routes; `negative_data_rejection`
  // is off (the Cookie header is fixed). The amounts, the scopes and the pages are in invoices.int.test.ts.
  it("finds no difference on the invoice routes, signed in as the accountant", async () => {
    await schemathesis(
      ["listInvoices", "getInvoice", "listInvoiceRefunds"],
      ["unsupported_method", "positive_data_acceptance", "negative_data_rejection"],
      [`Cookie: session=${c.accountantCookie}`, `Origin: ${ORIGIN}`],
    );
  });

  // FIN-11: the bank statements, signed in as the accountant. A made-up id is 404; a file of generated text reads no line (400) and the rest
  // of the rules depend on what is stored, so `positive_data_acceptance` is off like for the cash routes. The rules are in
  // bank-statements.int.test.ts.
  it("FIN-11 finds no difference on the bank statement operations, signed in as the accountant", async () => {
    await schemathesis(
      [
        "listBankStatements",
        "importBankStatement",
        "removeBankStatement",
        "listBankLines",
        "listBankLineCandidates",
        "matchBankLine",
        "setAsideBankLine",
        "reopenBankLine",
      ],
      ["unsupported_method", "positive_data_acceptance", "negative_data_rejection"],
      [`Cookie: session=${c.accountantCookie}`, `Origin: ${ORIGIN}`],
    );
  });

  // GES-07: mileage, maintenance, equipment and fleet expenses, signed in as Logistique. A made-up vehicle or record id is 404
  // and a rule across stored data is a documented 409 or 422 (`positive_data_acceptance`); the rules are in fleet.int.test.ts.
  it("GES-07 finds no difference on the fleet operations, signed in as Logistique", async () => {
    await schemathesis(
      [
        "listVehicleMileage",
        "addVehicleMileage",
        "removeVehicleMileage",
        "listVehicleMaintenance",
        "createVehicleMaintenance",
        "updateVehicleMaintenance",
        "removeVehicleMaintenance",
        "listEquipment",
        "createEquipment",
        "updateEquipment",
        "listFleetExpenses",
        "createFleetExpense",
        "getFleetExpense",
        "updateFleetExpense",
        "removeFleetExpense",
      ],
      ["unsupported_method", "positive_data_acceptance", "negative_data_rejection"],
      [`Cookie: session=${c.logisticsCookie}`, `Origin: ${ORIGIN}`],
    );
  });

  // GES-10: the supplier purchases, signed in as the accountant, who alone writes them. A made-up id is 404 and a rule across stored data
  // is a documented 422; the rules are in supplier-purchases.int.test.ts.
  it("GES-10 finds no difference on the supplier purchase operations, signed in as the accountant", async () => {
    await schemathesis(
      [
        "listSupplierPurchases",
        "createSupplierPurchase",
        "getSupplierPurchase",
        "updateSupplierPurchase",
        "removeSupplierPurchase",
      ],
      ["unsupported_method", "positive_data_acceptance", "negative_data_rejection"],
      [`Cookie: session=${c.accountantCookie}`, `Origin: ${ORIGIN}`],
    );
  });
});
