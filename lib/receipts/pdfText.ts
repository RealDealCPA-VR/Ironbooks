/**
 * PDF receipts (receipt capture): the text layer via pdfjs-dist, fully in-process (no worker
 * thread, no network). A PDF with no text — a phone "scan to PDF" or a scanner output — has its
 * page images pulled out and encoded as PNG so the offline OCR engine can read them.
 */
import { MAX_IMAGE_PIXELS, encodePng, expand1bpp, imageSizeOk, rotatePixels } from './png';

/** Pages read from one receipt PDF (receipts are short). Bank statements pass their own limits. */
const MAX_PAGES = 5;
/** Scanned receipt pages handed to OCR. */
const MAX_SCANNED_PAGES = 3;
/** pdf.js ImageKind */
const GRAYSCALE_1BPP = 1;
const RGB_24BPP = 2;
const RGBA_32BPP = 3;

async function loadPdfjs() {
  // Same loading as lib/services/qbGlFiles.ts: legacy (Node) build, in-process "fake worker",
  // static specifiers so Next's standalone tracing ships both files.
  const g = globalThis as { pdfjsWorker?: unknown };
  if (!g.pdfjsWorker) g.pdfjsWorker = await import('pdfjs-dist/legacy/build/pdf.worker.mjs');
  return import('pdfjs-dist/legacy/build/pdf.mjs');
}

export interface PdfReceiptContent {
  /** Text in reading order, one line per visual line. */
  text: string;
  pages: number;
  /** PNG images of scanned pages (all strips in drawing order). */
  scans: Buffer[];
  /** True when the PDF had more pages than MAX_PAGES. */
  truncatedPages?: boolean;
  /** True when more scanned pages existed than MAX_SCANNED_PAGES. */
  truncatedScans?: boolean;
}

interface Item {
  x: number;
  y: number;
  str: string;
  size: number;
}

/** One visual line of a page: its text and the pieces it was built from, left to right. */
export interface PdfLine {
  text: string;
  cells: Array<{ x: number; str: string }>;
}

function pdfLinesFromItems(items: Item[]): PdfLine[] {
  const sorted = [...items].sort((a, b) => b.y - a.y || a.x - b.x);
  const lines: { y: number; items: Item[] }[] = [];
  for (const it of sorted) {
    const tol = Math.max(1.5, it.size * 0.3);
    const line = lines.find((l) => Math.abs(l.y - it.y) <= tol);
    if (line) line.items.push(it);
    else lines.push({ y: it.y, items: [it] });
  }
  return lines
    .sort((a, b) => b.y - a.y)
    .map((l) => {
      const cells = l.items.sort((a, b) => a.x - b.x).map((i) => ({ x: i.x, str: i.str }));
      return { text: cells.map((c) => c.str).join('  ').trim(), cells };
    })
    .filter((l) => l.text);
}

export type PdfImage = { width: number; height: number; data?: Uint8Array | Uint8ClampedArray; kind?: number };

/** A page image as PNG; null for an image that is not readable or larger than MAX_IMAGE_PIXELS. */
export function imageToPng(img: PdfImage, rotateDeg = 0): Buffer | null {
  if (!img?.data || !img.width || !img.height) return null;
  // Skipped, never allocated: the declared size is the PDF's say-so (see MAX_IMAGE_PIXELS).
  if (!imageSizeOk(img.width, img.height)) return null;
  const data = img.data instanceof Uint8Array ? img.data : new Uint8Array(img.data.buffer, img.data.byteOffset, img.data.byteLength);
  let channels: 1 | 3 | 4;
  let pixels: Uint8Array;
  if (img.kind === GRAYSCALE_1BPP) {
    channels = 1;
    pixels = expand1bpp(img.width, img.height, data);
  } else if (img.kind === RGB_24BPP) {
    channels = 3;
    pixels = data;
  } else if (img.kind === RGBA_32BPP) {
    channels = 4;
    pixels = data;
  } else {
    return null;
  }
  const rotated = rotateDeg
    ? rotatePixels(img.width, img.height, pixels, channels, rotateDeg)
    : { width: img.width, height: img.height, pixels };
  return encodePng(rotated.width, rotated.height, rotated.pixels, channels);
}

/** Read a PDF receipt. Throws Error('unreadable') when the file can't be opened. */
export async function readPdfReceipt(bytes: Uint8Array): Promise<PdfReceiptContent> {
  const doc = await readPdfDocument(bytes, { maxPages: MAX_PAGES, maxScannedPages: MAX_SCANNED_PAGES });
  const allScans = doc.pageList.flatMap((p) => p.scan ?? []);
  return {
    text: doc.lines.map((l) => l.text).join('\n'),
    pages: doc.pages,
    scans: allScans.length ? allScans : doc.scans,
    truncatedPages: doc.pages > MAX_PAGES,
    truncatedScans: doc.truncatedScans,
  };
}

export interface PdfDocumentContent {
  /** Every visual line of the pages read, in reading order, with x positions. */
  lines: PdfLine[];
  pages: number;
  /** PNG images of scanned pages (pages with (almost) no text layer): the largest image of each. */
  scans: Buffer[];
  /** Page by page (pages read): the text layer's lines, and for a scanned page its images. */
  pageList: Array<{ lines: PdfLine[]; scan: Buffer[] | null }>;
  /** True when more scanned pages existed than maxScannedPages. */
  truncatedScans?: boolean;
}

/**
 * Read a PDF's text layer (and the images of scanned pages) — receipts and bank statements.
 * Throws Error('unreadable') when the file can't be opened.
 */
export async function readPdfDocument(
  bytes: Uint8Array,
  limits: { maxPages: number; maxScannedPages: number },
): Promise<PdfDocumentContent> {
  const pdfjs = await loadPdfjs();
  let doc;
  try {
    doc = await pdfjs.getDocument({
      data: new Uint8Array(bytes),
      isEvalSupported: false,
      useSystemFonts: false,
      disableFontFace: true,
      isOffscreenCanvasSupported: false,
      // pdf.js drops a larger image before decoding it (the page then reads as text only).
      maxImageSize: MAX_IMAGE_PIXELS,
      verbosity: 0,
    }).promise;
  } catch {
    throw new Error('unreadable');
  }
  const out: PdfLine[] = [];
  const scans: Buffer[] = [];
  const pageList: PdfDocumentContent['pageList'] = [];
  let truncatedScans = false;
  try {
    const pages = Math.min(doc.numPages, limits.maxPages);
    for (let p = 1; p <= pages; p++) {
      const page = await doc.getPage(p);
      const content = await page.getTextContent();
      const items: Item[] = [];
      for (const raw of content.items as Array<Record<string, unknown>>) {
        const str = typeof raw.str === 'string' ? raw.str : '';
        if (!str.trim()) continue;
        const tr = raw.transform as number[];
        items.push({ x: tr[4], y: tr[5], str, size: Math.abs(tr[3]) || Number(raw.height ?? 8) || 8 });
      }
      const lines = pdfLinesFromItems(items);
      out.push(...lines);
      // A page without a real text layer is a scan: hand its images to OCR.
      //  - <20 non-whitespace chars is almost certainly a scan or blank page;
      //  - 20..250 chars with no money amount catches scanner stamps / fax headers / page numbers
      //    without misclassifying dense text cover pages (>250 chars).
      const pageText = lines.map((l) => l.text).join(' ');
      const nonWsLen = pageText.replace(/\s/g, '').length;
      const hasMoney = /\d[.,]\d{2}(?!\d)/.test(pageText);
      const looksScanned = nonWsLen < 20 || (nonWsLen < 250 && !hasMoney);
      let scan: Buffer[] | null = null;
      if (looksScanned) {
        if (scans.length < limits.maxScannedPages) {
          const rotateDeg = typeof page.rotate === 'number' ? page.rotate : 0;
          const pngs = await pageImages(pdfjs, page, {
            rotateDeg,
            // When the page already carries some text (e.g. a short cover note), ignore tiny logos/icons.
            minScanPixels: nonWsLen >= 20 ? 150_000 : 0,
            minScanSide: nonWsLen >= 20 ? 250 : 0,
          });
          if (pngs.length) {
            scan = pngs.map((pg) => pg.png);
            scans.push([...pngs].sort((a, b) => b.area - a.area)[0].png);
          }
        } else {
          truncatedScans = true;
        }
      }
      pageList.push({ lines, scan });
      page.cleanup();
    }
    return { lines: out, pages: doc.numPages, scans, pageList, truncatedScans };
  } finally {
    await doc.destroy();
  }
}

/**
 * The images a scanned page is made of, as PNG, in drawing order (top to bottom for a scanner).
 * Most scanners store a page as one image; some store it as several strips — every image at least
 * a sixth the size of the largest is kept (logos and specks are not).
 */
export async function pageImages(
  pdfjs: { OPS: Record<string, number> },
  page: {
    getOperatorList(): Promise<{ fnArray: number[]; argsArray: unknown[][] }>;
    objs: { get(id: string, cb?: (v: unknown) => void): unknown };
    commonObjs?: { get(id: string, cb?: (v: unknown) => void): unknown };
  },
  opts: { rotateDeg?: number; minScanPixels?: number; minScanSide?: number } = {},
): Promise<Array<{ png: Buffer; area: number }>> {
  try {
    const ops = await page.getOperatorList();
    const imageOps = new Set<number>(
      [
        pdfjs.OPS.paintImageXObject,
        pdfjs.OPS.paintInlineImageXObject,
        pdfjs.OPS.paintImageMaskXObject,
        pdfjs.OPS.paintImageXObjectRepeat,
      ].filter((v): v is number => typeof v === 'number'),
    );
    const found: PdfImage[] = [];
    for (let i = 0; i < ops.fnArray.length; i++) {
      const fn = ops.fnArray[i];
      if (!imageOps.has(fn)) continue;
      const arg = ops.argsArray[i]?.[0];
      let img: PdfImage | null = null;
      if (arg && typeof arg === 'object') img = arg as PdfImage; // inline image
      else if (typeof arg === 'string') {
        img = await new Promise<PdfImage | null>((resolve) => {
          const timer = setTimeout(() => resolve(null), 5000);
          try {
            // An image used on several pages is kept in the document-wide store ("g_…" ids).
            const store = arg.startsWith('g_') && page.commonObjs ? page.commonObjs : page.objs;
            store.get(arg, (v) => {
              clearTimeout(timer);
              resolve((v as PdfImage) ?? null);
            });
          } catch {
            clearTimeout(timer);
            resolve(null);
          }
        });
      }
      // An image over the size cap is left out here too (pdf.js normally drops it already), so
      // it is never expanded and does not make the page's real images look small next to it.
      if (img?.data && img.width && img.height && imageSizeOk(img.width, img.height)) found.push(img);
    }
    if (!found.length) return [];
    const maxArea = Math.max(...found.map((f) => f.width * f.height));
    const minPx = opts.minScanPixels ?? 0;
    const minSide = opts.minScanSide ?? 0;
    const out: Array<{ png: Buffer; area: number }> = [];
    for (const f of found) {
      const area = f.width * f.height;
      if (area * 6 < maxArea) continue;
      if (minPx > 0 && (area < minPx || f.width < minSide || f.height < minSide)) continue;
      const png = imageToPng(f, opts.rotateDeg ?? 0);
      if (png) out.push({ png, area });
    }
    return out;
  } catch {
    return [];
  }
}
