import { TtnRejectedError, TtnUnavailableError, type TtnAnswer, type TtnClient } from "./client.ts";

/** An in-memory TTN for the tests and the `fake` mode (INV8). It sends nothing anywhere. */
export class FakeTtn implements TtnClient {
  /** While true, every call throws `TtnUnavailableError`. */
  down = false;
  /** The next submit records the invoice, then throws `TtnUnavailableError` (the answer is lost). */
  loseNextAnswer = false;
  /** The invoice numbers, one entry per submit that TTN received (accepted or lost). */
  readonly received: string[] = [];
  private readonly answers = new Map<string, TtnAnswer>();
  private rejection: string | null = null;
  private sequence = 0;

  /** The next submit is refused with this code. */
  rejectNext(code: string): void {
    this.rejection = code;
  }

  async submit(xml: string, meta: { number: string; sellerTaxId: string }): Promise<TtnAnswer> {
    if (this.down) throw new TtnUnavailableError();
    if (this.rejection !== null) {
      const code = this.rejection;
      this.rejection = null;
      throw new TtnRejectedError(code);
    }
    if (this.answers.has(meta.number)) throw new TtnRejectedError("duplicate");
    this.sequence += 1;
    const reference = `TTN-FAKE-${String(this.sequence).padStart(8, "0")}`;
    const total = /<Moa[^>]*I-180[^>]*><Amount[^>]*>([^<]*)</.exec(xml)?.[1] ?? "";
    const answer = { reference, qr: `${reference}|${meta.number}|${total}` };
    this.answers.set(meta.number, answer);
    this.received.push(meta.number);
    if (this.loseNextAnswer) {
      this.loseNextAnswer = false;
      throw new TtnUnavailableError();
    }
    return answer;
  }

  async find(number: string): Promise<TtnAnswer | null> {
    if (this.down) throw new TtnUnavailableError();
    return this.answers.get(number) ?? null;
  }
}
