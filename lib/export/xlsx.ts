/**
 * Minimal .xlsx writer with zero new dependencies — builds the Office Open XML
 * package by hand (it is just a zip of XML parts) using adm-zip, which the app
 * already ships for backups/imports.
 *
 * Includes a clean styles part (xl/styles.xml) for QuickBooks-grade spreadsheet
 * formatting: bold title, muted subtitle, shaded bold header row, accounting
 * number formatting (#,##0.00;(#,##0.00);"-"), bold top/double-bottom totals
 * rows, auto-fitted column widths, and frozen header panes.
 */
import AdmZip from 'adm-zip';

export interface XlsxColumn {
  header: string;
  /** Hint: values in this column should be written as numbers when they parse. */
  numeric?: boolean;
}

export type XlsxCell = string | number | null | undefined;

export interface XlsxSheetInput {
  /** Worksheet tab name (sanitized + truncated to Excel's 31-char limit). */
  sheetName?: string;
  /** Optional report title placed in A1. */
  title?: string;
  /** Optional subtitle (date range etc.) placed under the title. */
  subtitle?: string;
  columns: XlsxColumn[];
  rows: XlsxCell[][];
  /** Optional totals/footer rows appended after the data rows. */
  totals?: XlsxCell[][];
  /** The report's notes ("only the first 50,000 lines…"): after a blank row, one per row, as text. */
  notes?: string[];
}

/**
 * Characters XML 1.0 cannot carry at all (C0 controls other than tab / line feed / carriage
 * return, U+FFFE / U+FFFF and unpaired surrogates). One of them anywhere in a memo (imported bank
 * or IIF data, pasted text) made Excel refuse to open the whole workbook.
 */
const XML_INVALID = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

/** Escape a string for use inside XML text/attributes (dropping the characters XML forbids). */
function xmlEscape(value: string): string {
  return value
    .replace(XML_INVALID, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/** 0-based column index -> spreadsheet column letters (0 -> A, 26 -> AA). */
export function columnRef(index: number): string {
  let ref = '';
  let i = index;
  while (i >= 0) {
    ref = String.fromCharCode(65 + (i % 26)) + ref;
    i = Math.floor(i / 26) - 1;
  }
  return ref;
}

/**
 * Excel forbids []:*?/\ and control characters in sheet names, a name that starts or ends with
 * an apostrophe, and more than 31 characters.
 */
function sanitizeSheetName(name: string): string {
  const cleaned = name.replace(XML_INVALID, '').replace(/[[\]:*?/\\\u0000-\u001F]/g, ' ').trim();
  // Cut by characters, not UTF-16 units, so an emoji is never split into a lone surrogate.
  const cut = Array.from(cleaned || 'Report').slice(0, 31).join('');
  return cut.replace(/^'+|'+$/g, '').trim() || 'Report';
}

/** True when the cell should be emitted as a real number cell. */
function isNumericValue(value: XlsxCell, columnNumeric: boolean): boolean {
  if (typeof value === 'number') return Number.isFinite(value);
  if (!columnNumeric) return false;
  if (typeof value !== 'string' || value.trim() === '') return false;
  // Money strings like "1234.50" / "-12.00" — but not "1,234.50" or "12%".
  return /^-?\d+(\.\d+)?$/.test(value.trim());
}

/** Style indices matching STYLES_XML cellXfs below. */
const STYLE_TITLE = 1;
const STYLE_SUBTITLE = 2;
const STYLE_HEADER_TEXT = 3;
const STYLE_HEADER_NUM = 4;
const STYLE_DATA_NUM = 5;
const STYLE_TOTAL_TEXT = 6;
const STYLE_TOTAL_NUM = 7;

function cellXml(ref: string, value: XlsxCell, columnNumeric: boolean, styleIndex?: number): string {
  if (value === null || value === undefined || value === '') return '';
  const sAttr = styleIndex ? ` s="${styleIndex}"` : '';
  if (isNumericValue(value, columnNumeric)) {
    return `<c r="${ref}"${sAttr}><v>${Number(value)}</v></c>`;
  }
  return `<c r="${ref}"${sAttr} t="inlineStr"><is><t xml:space="preserve">${xmlEscape(String(value))}</t></is></c>`;
}

type RowStyleKind = 'plain' | 'title' | 'subtitle' | 'header' | 'data' | 'total';

function styleForCell(kind: RowStyleKind, numericCol: boolean, isNumVal: boolean): number | undefined {
  switch (kind) {
    case 'title':
      return STYLE_TITLE;
    case 'subtitle':
      return STYLE_SUBTITLE;
    case 'header':
      return numericCol ? STYLE_HEADER_NUM : STYLE_HEADER_TEXT;
    case 'data':
      return isNumVal ? STYLE_DATA_NUM : undefined;
    case 'total':
      return isNumVal || numericCol ? STYLE_TOTAL_NUM : STYLE_TOTAL_TEXT;
    default:
      return undefined;
  }
}

function rowXml(
  rowNumber: number,
  cells: XlsxCell[],
  columns: XlsxColumn[],
  kind: RowStyleKind = 'plain',
): string {
  const parts: string[] = [];
  for (let i = 0; i < cells.length; i++) {
    const numCol = columns[i]?.numeric ?? false;
    const isNumVal = kind === 'header' || kind === 'title' || kind === 'subtitle'
      ? false
      : isNumericValue(cells[i], numCol);
    const s = styleForCell(kind, numCol, isNumVal);
    const xml = cellXml(`${columnRef(i)}${rowNumber}`, cells[i], kind === 'header' ? false : numCol, s);
    if (xml) parts.push(xml);
  }
  return `<row r="${rowNumber}">${parts.join('')}</row>`;
}

/** Auto-calculate Excel column widths from headers, data rows, and totals (bounded 10..52 chars). */
function colsXml(input: XlsxSheetInput): string {
  const widths = input.columns.map((c) => Math.max(10, c.header.length + 3));
  const scan = (row: XlsxCell[]) => {
    for (let i = 0; i < input.columns.length; i++) {
      const val = row[i];
      if (val === null || val === undefined || val === '') continue;
      const len = String(val).length + (input.columns[i]?.numeric ? 5 : 2);
      if (len > widths[i]) widths[i] = len;
    }
  };
  for (const r of input.rows) scan(r);
  for (const t of input.totals ?? []) scan(t);
  return (
    '<cols>' +
    widths
      .map((w, i) => `<col min="${i + 1}" max="${i + 1}" width="${Math.min(52, Math.max(10, w))}" customWidth="1"/>`)
      .join('') +
    '</cols>'
  );
}

/** Build the worksheet XML part from the sheet input. */
function worksheetXml(input: XlsxSheetInput): string {
  const rows: string[] = [];
  let rowNumber = 1;
  if (input.title) {
    rows.push(rowXml(rowNumber++, [input.title], input.columns, 'title'));
  }
  if (input.subtitle) {
    rows.push(rowXml(rowNumber++, [input.subtitle], input.columns, 'subtitle'));
  }
  if (input.title || input.subtitle) rowNumber++; // blank spacer row
  const headerRowNumber = rowNumber;
  rows.push(rowXml(rowNumber++, input.columns.map((c) => c.header), input.columns, 'header'));
  for (const dataRow of input.rows) {
    rows.push(rowXml(rowNumber++, dataRow, input.columns, 'data'));
  }
  for (const totalsRow of input.totals ?? []) {
    rows.push(rowXml(rowNumber++, totalsRow, input.columns, 'total'));
  }
  const notes = (input.notes ?? []).filter((n) => typeof n === 'string' && n.trim() !== '');
  if (notes.length > 0) rowNumber++; // blank spacer row
  for (const note of notes) {
    // Always plain text, whatever the first column holds.
    rows.push(`<row r="${rowNumber}">${cellXml(`A${rowNumber}`, note, false)}</row>`);
    rowNumber++;
  }
  const sheetViews =
    `<sheetViews><sheetView workbookViewId="0">` +
    `<pane ySplit="${headerRowNumber}" topLeftCell="A${headerRowNumber + 1}" activePane="bottomLeft" state="frozen"/>` +
    `</sheetView></sheetViews>`;
  return (
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
    sheetViews +
    colsXml(input) +
    `<sheetData>${rows.join('')}</sheetData>` +
    '</worksheet>'
  );
}

/**
 * Shared styles part:
 *   0: Default text
 *   1: Report title (14pt bold navy)
 *   2: Report subtitle (10pt italic slate)
 *   3: Column header left (11pt bold navy, light slate fill, thin bottom border)
 *   4: Column header right (11pt bold navy, light slate fill, thin bottom border)
 *   5: Numeric data (accounting format #,##0.00;(#,##0.00);"-", right aligned)
 *   6: Totals text (11pt bold, thin top border, double bottom border)
 *   7: Totals numeric (11pt bold, accounting format, thin top border, double bottom border)
 */
const STYLES_XML =
  '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
  '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
  '<numFmts count="1">' +
  '<numFmt numFmtId="164" formatCode="#,##0.00;(#,##0.00);&quot;-&quot;"/>' +
  '</numFmts>' +
  '<fonts count="4">' +
  '<font><sz val="11"/><name val="Calibri"/></font>' +
  '<font><b/><sz val="14"/><color rgb="FF1E293B"/><name val="Calibri"/></font>' +
  '<font><i/><sz val="10"/><color rgb="FF475569"/><name val="Calibri"/></font>' +
  '<font><b/><sz val="11"/><color rgb="FF1E293B"/><name val="Calibri"/></font>' +
  '</fonts>' +
  '<fills count="3">' +
  '<fill><patternFill patternType="none"/></fill>' +
  '<fill><patternFill patternType="gray125"/></fill>' +
  '<fill><patternFill patternType="solid"><fgColor rgb="FFF1F5F9"/><bgColor indexed="64"/></patternFill></fill>' +
  '</fills>' +
  '<borders count="3">' +
  '<border><left/><right/><top/><bottom/><diagonal/></border>' +
  '<border><left/><right/><top/><bottom style="thin"><color rgb="FFCBD5E1"/></bottom><diagonal/></border>' +
  '<border><left/><right/><top style="thin"><color rgb="FF334155"/></top><bottom style="double"><color rgb="FF334155"/></bottom><diagonal/></border>' +
  '</borders>' +
  '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>' +
  '<cellXfs count="8">' +
  '<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>' +
  '<xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/>' +
  '<xf numFmtId="0" fontId="2" fillId="0" borderId="0" xfId="0" applyFont="1"/>' +
  '<xf numFmtId="0" fontId="3" fillId="2" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="left" vertical="center"/></xf>' +
  '<xf numFmtId="0" fontId="3" fillId="2" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="right" vertical="center"/></xf>' +
  '<xf numFmtId="164" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1" applyAlignment="1"><alignment horizontal="right"/></xf>' +
  '<xf numFmtId="0" fontId="3" fillId="0" borderId="2" xfId="0" applyFont="1" applyBorder="1"/>' +
  '<xf numFmtId="164" fontId="3" fillId="0" borderId="2" xfId="0" applyNumberFormat="1" applyFont="1" applyBorder="1" applyAlignment="1"><alignment horizontal="right"/></xf>' +
  '</cellXfs>' +
  '</styleSheet>';

const CONTENT_TYPES_XML =
  '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
  '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
  '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
  '<Default Extension="xml" ContentType="application/xml"/>' +
  '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
  '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>' +
  '<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>' +
  '</Types>';

const ROOT_RELS_XML =
  '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
  '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
  '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>' +
  '</Relationships>';

const WORKBOOK_RELS_XML =
  '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
  '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
  '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>' +
  '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>' +
  '</Relationships>';

function workbookXml(sheetName: string): string {
  return (
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" ' +
    'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
    `<sheets><sheet name="${xmlEscape(sheetName)}" sheetId="1" r:id="rId1"/></sheets>` +
    '</workbook>'
  );
}

/**
 * Build a complete .xlsx file (as a Buffer) from columns + rows.
 * Inline strings only — no shared-strings table — so the part set stays tiny.
 */
export function buildXlsx(input: XlsxSheetInput): Buffer {
  if (!input.columns?.length) {
    throw new Error('buildXlsx requires at least one column.');
  }
  const sheetName = sanitizeSheetName(input.sheetName ?? input.title ?? 'Report');
  const zip = new AdmZip();
  const add = (path: string, xml: string) => zip.addFile(path, Buffer.from(xml, 'utf-8'));
  add('[Content_Types].xml', CONTENT_TYPES_XML);
  add('_rels/.rels', ROOT_RELS_XML);
  add('xl/workbook.xml', workbookXml(sheetName));
  add('xl/_rels/workbook.xml.rels', WORKBOOK_RELS_XML);
  add('xl/styles.xml', STYLES_XML);
  add('xl/worksheets/sheet1.xml', worksheetXml(input));
  return zip.toBuffer();
}

// ---------------------------------------------------------------------------
// Multi-sheet workbooks (shareable ledger export). Same minimal part set, one
// worksheet part per sheet; sheet names are de-duplicated (Excel requires it).
// ---------------------------------------------------------------------------

/** Build an .xlsx workbook with one worksheet per input sheet. */
export function buildXlsxWorkbook(sheets: XlsxSheetInput[]): Buffer {
  if (!sheets.length) throw new Error('buildXlsxWorkbook requires at least one sheet.');
  const names: string[] = [];
  for (const s of sheets) {
    if (!s.columns?.length) throw new Error('buildXlsxWorkbook: every sheet needs at least one column.');
    const base = sanitizeSheetName(s.sheetName ?? s.title ?? 'Sheet');
    let name = base;
    for (let i = 2; names.some((n) => n.toLowerCase() === name.toLowerCase()); i++) {
      const suffix = ` (${i})`;
      name = base.slice(0, 31 - suffix.length) + suffix;
    }
    names.push(name);
  }
  const contentTypes =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
    '<Default Extension="xml" ContentType="application/xml"/>' +
    '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
    '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>' +
    names
      .map(
        (_n, i) =>
          `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`,
      )
      .join('') +
    '</Types>';
  const stylesRelId = `rId${names.length + 1}`;
  const workbookRels =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    names
      .map(
        (_n, i) =>
          `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`,
      )
      .join('') +
    `<Relationship Id="${stylesRelId}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>` +
    '</Relationships>';
  const workbook =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" ' +
    'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>' +
    names.map((n, i) => `<sheet name="${xmlEscape(n)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join('') +
    '</sheets></workbook>';

  const zip = new AdmZip();
  const add = (path: string, xml: string) => zip.addFile(path, Buffer.from(xml, 'utf-8'));
  add('[Content_Types].xml', contentTypes);
  add('_rels/.rels', ROOT_RELS_XML);
  add('xl/workbook.xml', workbook);
  add('xl/_rels/workbook.xml.rels', workbookRels);
  add('xl/styles.xml', STYLES_XML);
  sheets.forEach((s, i) => add(`xl/worksheets/sheet${i + 1}.xml`, worksheetXml(s)));
  return zip.toBuffer();
}
