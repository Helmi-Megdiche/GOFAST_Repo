/** FIN-03: what the API needs of TTN (El Fatoora). The real client arrives with TTN's access; today only the fake exists (INV8). */
export type TtnAnswer = { reference: string; qr: string };

/** `signal` is aborted when the call takes too long: the real client passes it to `fetch`. */
export interface TtnClient {
  /** Sends the TEIF file of one invoice or credit note. Throws `TtnUnavailableError` (down, timeout, lost answer) or `TtnRejectedError` (TTN refused it). */
  submit(
    xml: string,
    meta: { number: string; sellerTaxId: string },
    signal: AbortSignal,
  ): Promise<TtnAnswer>;
  /** Asks TTN whether it received this document number (invoice or credit note) (after a lost answer). Null when it did not, and null for a document TTN
   *  REFUSED: a refused credit note is looked up before it is sent again (ZA5), and an answer here records it as accepted. */
  find(number: string, signal: AbortSignal): Promise<TtnAnswer | null>;
}

export class TtnUnavailableError extends Error {
  constructor() {
    super("TTN is unavailable");
    this.name = "TtnUnavailableError";
  }
}

/** The error carries TTN's CODE only (stored and alerted): never a message that could hold personal data. */
export class TtnRejectedError extends Error {
  constructor(readonly code: string) {
    super("TTN rejected the document");
    this.name = "TtnRejectedError";
  }
}

/** A call to TTN took longer than the timeout: TTN counts as unavailable (ttnDown), the answer may still arrive later. */
export class TtnTimeoutError extends TtnUnavailableError {
  constructor() {
    super();
    this.name = "TtnTimeoutError";
  }
}
