import { ApiError } from "../http/errors.ts";
import type { Actor } from "../http/session.ts";
import { creditNoteModel, invoiceModel, receiptModel } from "./documents/model.ts";
import type { CreditNoteRow, DocumentModel, PaymentRow } from "./documents/model.ts";
import { render } from "./documents/render.ts";
import type { InvoicesPort } from "./invoices.service.ts";
import { requireMoneyReader, type CompanyMoneyPort } from "../merchants/company-money.ts";

// INV7 (ESP-05): the invoice, the payment receipt and the credit note as PDFs, made on each call from what is stored and never kept. The scope
// is that of reading the invoice (RLS of 0063 and 0070).

export type Lang = DocumentModel["lang"];
export type PdfFile = { fileName: string; pdf: Buffer };

export interface InvoiceDocumentsPort {
  /** The payments of an invoice the actor may read, in the order they were paid. */
  payments(actor: Actor, invoiceId: string): Promise<PaymentRow[]>;
  /** The issued credit notes of an invoice the actor reads, oldest first. */
  issuedCreditNotesOf(
    actor: Actor,
    invoiceId: string,
  ): Promise<{ number: string; issued_at: string; total_millimes: number }[]>;
  /** null when unknown, not issued, or not the caller's. */
  issuedCreditNote(
    actor: Actor,
    id: string,
  ): Promise<(CreditNoteRow & { invoice_id: string }) | null>;
}

export const pdfFile = async (model: DocumentModel): Promise<PdfFile> => ({
  fileName: model.fileName,
  pdf: await render(model),
});

export class InvoiceDocumentsService {
  private readonly now: () => Date;
  constructor(
    private readonly d: {
      invoices: InvoicesPort;
      port: InvoiceDocumentsPort;
      money: CompanyMoneyPort;
      now?: () => Date;
    },
  ) {
    this.now = d.now ?? (() => new Date());
  }

  /** Another account's invoice answers like an unknown one (EX09). */
  private async detail(actor: Actor, id: string) {
    const invoice = await this.d.invoices.get(actor, id, this.now().toISOString());
    if (!invoice) throw new ApiError("NOT_FOUND");
    return invoice;
  }

  async invoice(actor: Actor, id: string, lang: Lang): Promise<PdfFile> {
    await requireMoneyReader(this.d.money, actor);
    const invoice = await this.detail(actor, id);
    return pdfFile(invoiceModel(invoice, lang, await this.d.port.issuedCreditNotesOf(actor, id)));
  }

  async receipt(actor: Actor, id: string, lang: Lang): Promise<PdfFile> {
    await requireMoneyReader(this.d.money, actor);
    const invoice = await this.detail(actor, id);
    const payments = await this.d.port.payments(actor, id);
    if (!payments.some((p) => p.canceled_at === null))
      throw new ApiError("STATE_CONFLICT", [{ name: "status", reason: "noPayment" }]);
    return pdfFile(receiptModel(invoice, payments, lang));
  }

  async creditNote(actor: Actor, id: string, lang: Lang): Promise<PdfFile> {
    await requireMoneyReader(this.d.money, actor);
    const note = await this.d.port.issuedCreditNote(actor, id);
    if (!note) throw new ApiError("NOT_FOUND");
    return pdfFile(creditNoteModel(note, await this.detail(actor, note.invoice_id), lang));
  }
}
