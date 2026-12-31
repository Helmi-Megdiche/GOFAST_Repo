import { PROVISIONAL } from "../provisional.ts";

/** The figures the API runs with (SEC3). */
export const REAL_CAPS = { ...PROVISIONAL.newAccounts };

// A setup file of every integration test: most of them place many orders for one new account, to the same phone, about something else. The
// three caps are lifted there; the files about the caps put the real figures back.
export const useRealCaps = (): void => void Object.assign(PROVISIONAL.newAccounts, REAL_CAPS);
export const liftCaps = (): void =>
  void Object.assign(PROVISIONAL.newAccounts, {
    companyOrders: Infinity,
    waitingOrders: Infinity,
    recipientOrders: Infinity,
  });
liftCaps();
