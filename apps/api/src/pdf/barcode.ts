import { code128 } from "@fastgo/domain";
import { PRINT_COLORS } from "@fastgo/ui/print-colors";

// BO-08 LIV-05: the Code 128 bars of a parcel barcode, drawn alike on the labels and the order slip. They are never mirrored.

/** How many modules wide `text` is, without its quiet zones. */
export const barModules = (text: string): number => code128(text).reduce((sum, w) => sum + w, 0);

/** Fills the bars of `text` from the left edge `x`, each module `unit` points wide. */
export function drawBars(
  doc: PDFKit.PDFDocument,
  text: string,
  { x, y, unit, height }: { x: number; y: number; unit: number; height: number },
): void {
  code128(text).forEach((w, i) => {
    if (i % 2 === 0) doc.rect(x, y, w * unit, height);
    x += w * unit;
  });
  doc.fill(PRINT_COLORS.ink);
}
