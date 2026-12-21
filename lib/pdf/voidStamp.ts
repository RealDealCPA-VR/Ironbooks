/**
 * "VOID" across every page of a voided form. A voided invoice, sales receipt or credit memo used
 * to print and email exactly like a live one: nothing on the page said it no longer counts.
 * (lib/pdf/paystub.ts stamps a voided paycheck the same way.)
 *
 * Works on the finished PDF, so it covers both the template layout and the older built-in ones.
 */
import { PDFDocument, StandardFonts, degrees, rgb } from 'pdf-lib';

export const VOID_STAMP = 'VOID';
export const VOID_STAMP_NOTE = 'VOID - this document was voided and is not owed or payable.';

export async function stampVoid(bytes: Uint8Array): Promise<Uint8Array> {
  const pdf = await PDFDocument.load(bytes);
  const bold = await pdf.embedFont(StandardFonts.HelveticaBold);
  const red = rgb(0.85, 0.15, 0.15);
  const angle = Math.PI / 6;
  for (const page of pdf.getPages()) {
    const { width, height } = page.getSize();
    const size = Math.max(48, Math.min(width, height) / 5);
    const w = bold.widthOfTextAtSize(VOID_STAMP, size);
    page.drawText(VOID_STAMP, {
      x: (width - w * Math.cos(angle)) / 2,
      y: height / 2 - (w * Math.sin(angle)) / 2,
      font: bold,
      size,
      color: red,
      opacity: 0.35,
      rotate: degrees(30),
    });
    // A plain line too: it survives a fax or a black-and-white copy, and reads as text.
    const noteSize = 9;
    page.drawText(VOID_STAMP_NOTE, {
      x: (width - bold.widthOfTextAtSize(VOID_STAMP_NOTE, noteSize)) / 2,
      y: height - 14,
      font: bold,
      size: noteSize,
      color: red,
    });
  }
  return pdf.save();
}

/** `bytes` stamped when the form's status is 'void', unchanged otherwise. */
export async function stampIfVoid(bytes: Uint8Array, status: string | null | undefined): Promise<Uint8Array> {
  return status === 'void' ? stampVoid(bytes) : bytes;
}
