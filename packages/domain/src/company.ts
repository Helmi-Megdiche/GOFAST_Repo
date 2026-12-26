/** PRO-01, FIN-01: the limits of `TaxNumberInput` and `BillingAddressInput` in the contract. */
export const TAX_NUMBER_MAX_LENGTH = 40;
export const BILLING_ADDRESS_MAX_LENGTH = 300;

/**
 * A light check of a matricule fiscal. PROVISIONAL: the cahier gives no format, so only the characters are checked (Latin letters, digits,
 * spaces, `/`, `.` and `-`, with at least one digit), as the contract does.
 */
export const isTaxNumber = (text: string): boolean => {
  const value = text.trim();
  return (
    value.length <= TAX_NUMBER_MAX_LENGTH && /^[0-9A-Za-z ./-]*[0-9][0-9A-Za-z ./-]*$/.test(value)
  );
};
