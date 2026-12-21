/**
 * Test helper: every string a pdf-lib PDF draws, read back from the page content streams with its
 * page, position, font size and printed width. A test can then check that an amount lands in the
 * right box or column of a form, not only that the bytes are a PDF or that the number is somewhere
 * on the page.
 *
 * pdf-lib draws each drawText as its own BT … ET block: `/F 10 Tf`, `1 0 0 1 x y Tm`, `<hex> Tj`.
 * Rotated text (the VOID and SANDBOX stamps) has another matrix and is left out.
 */
import {
  PDFArray,
  PDFDict,
  PDFDocument,
  PDFName,
  PDFRawStream,
  StandardFonts,
  decodePDFRawStream,
  type PDFFont,
} from 'pdf-lib';

export interface DrawnText {
  /** 1-based page number. */
  page: number;
  text: string;
  /** Left edge and baseline, in points from the bottom-left corner of the page. */
  x: number;
  y: number;
  size: number;
  /** The standard font's name (Helvetica, Helvetica-Bold, …). */
  font: string;
  /** Printed width, and the right edge (x + width), in points. */
  width: number;
  right: number;
}

const STANDARD = new Set<string>(Object.values(StandardFonts));

export async function drawnText(bytes: Uint8Array): Promise<DrawnText[]> {
  const doc = await PDFDocument.load(bytes);
  const metrics = await PDFDocument.create();
  const fonts = new Map<string, PDFFont | null>();
  const fontOf = async (base: string): Promise<PDFFont | null> => {
    if (!fonts.has(base)) fonts.set(base, STANDARD.has(base) ? await metrics.embedFont(base as StandardFonts) : null);
    return fonts.get(base)!;
  };
  // Standard fonts are WinAnsi; the WHATWG "latin1" decoder is windows-1252.
  const winAnsi = new TextDecoder('latin1');
  const out: DrawnText[] = [];

  for (const [index, page] of doc.getPages().entries()) {
    const baseOf = new Map<string, string>();
    const fontDict = page.node.Resources()?.lookupMaybe(PDFName.of('Font'), PDFDict);
    for (const [name, ref] of fontDict?.entries() ?? []) {
      const dict = doc.context.lookup(ref, PDFDict);
      const base = dict.lookupMaybe(PDFName.of('BaseFont'), PDFName)?.asString() ?? '';
      baseOf.set(name.asString().replace(/^\//, ''), base.replace(/^\//, ''));
    }
    const contents = page.node.Contents();
    const streams = contents instanceof PDFArray ? contents.asArray().map((r) => doc.context.lookup(r)) : [contents];
    const content = streams
      .filter((s): s is PDFRawStream => s instanceof PDFRawStream)
      .map((s) => Buffer.from(decodePDFRawStream(s).decode()).toString('latin1'))
      .join('\n');

    for (const block of content.split(/\bBT\b/).slice(1)) {
      const body = block.split(/\bET\b/)[0];
      const tf = /\/(\S+)\s+(-?[\d.]+)\s+Tf/.exec(body);
      const tm = /(-?[\d.]+)\s+(-?[\d.]+)\s+(-?[\d.]+)\s+(-?[\d.]+)\s+(-?[\d.]+)\s+(-?[\d.]+)\s+Tm/.exec(body);
      const tj = /<([0-9A-Fa-f]*)>\s*Tj/.exec(body);
      if (!tf || !tm || !tj) continue;
      const [a, b, c, d] = tm.slice(1, 5).map(Number);
      if (a !== 1 || b !== 0 || c !== 0 || d !== 1) continue; // rotated stamp
      const text = winAnsi.decode(Buffer.from(tj[1], 'hex'));
      if (!text) continue; // an empty table cell draws an empty string: nothing printed
      const size = Number(tf[2]);
      const font = baseOf.get(tf[1]) ?? tf[1];
      const f = await fontOf(font);
      const width = f ? f.widthOfTextAtSize(text, size) : NaN;
      const x = Number(tm[5]);
      out.push({ page: index + 1, text, x, y: Number(tm[6]), size, font, width, right: x + width });
    }
  }
  return out;
}

/** The drawn strings equal to `text` (exact match). */
export function findText(items: DrawnText[], text: string): DrawnText[] {
  return items.filter((i) => i.text === text);
}

/** The one drawn string equal to `text`; throws when there is none or more than one. */
export function onlyText(items: DrawnText[], text: string): DrawnText {
  const hits = findText(items, text);
  if (hits.length !== 1) throw new Error(`expected one "${text}" on the page, found ${hits.length}`);
  return hits[0];
}

/** The strings drawn on the same baseline as `of` (within half a point), left to right. */
export function sameRow(items: DrawnText[], of: DrawnText): DrawnText[] {
  return items.filter((i) => i.page === of.page && Math.abs(i.y - of.y) < 0.5).sort((p, q) => p.x - q.x);
}
