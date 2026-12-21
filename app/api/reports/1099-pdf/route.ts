/**
 * GET /api/reports/1099-pdf?vendorId=<uuid>&year=<number>
 * GET /api/reports/1099-pdf?all=1&year=<number>
 *
 * Uses nec1099Recipients (the 1099 worksheet's NEC box 1, which follows the 1099 account
 * mapping) to look up the vendor's nonemployee compensation for the year, then renders a
 * 1099-NEC PDF and returns it inline. With all=1 the PDF holds every vendor that gets a 1099-NEC
 * that year, one page each, largest box 1 first, as nec1099Recipients lists them (the 1099
 * Worksheets' "Print all 1099-NEC").
 *
 * Returns 404 if the vendor gets no 1099-NEC that year (not a 1099 vendor, NEC box 1 below the year's threshold,
 * or its payments map to 1099-MISC boxes), or, with all=1, if no vendor does.
 */
import { NextRequest, NextResponse } from 'next/server';
import { getServerContext } from '@/lib/context';
import { nec1099Recipients, payer1099Info, recipient1099Addresses } from '@/lib/services/form1099Xml';
import { ServiceError } from '@/lib/services/_base';
import { render1099NecPdf, render1099NecPdfs } from '@/lib/pdf/form1099';
import { serviceErrorStatus } from '@/lib/routeErrors';
import { threshold1099Label } from '@/lib/form1099Threshold';

function errorResponse(err: unknown) {
  if (err instanceof ServiceError) {
    const status = serviceErrorStatus(err.code);
    return NextResponse.json({ error: err.message, code: err.code }, { status });
  }
  console.error('[reports/1099-pdf] unexpected error:', err);
  return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
}

export async function GET(req: NextRequest) {
  try {
    const ctx = await getServerContext();
    const { searchParams } = req.nextUrl;

    const all = searchParams.get('all') === '1';
    const vendorId = searchParams.get('vendorId');
    if (!vendorId && !all) {
      return NextResponse.json(
        { error: 'vendorId query parameter is required (or all=1 for every vendor).' },
        { status: 400 },
      );
    }

    const yearParam = searchParams.get('year');
    if (!yearParam) {
      return NextResponse.json(
        { error: 'year query parameter is required.' },
        { status: 400 },
      );
    }

    const year = parseInt(yearParam, 10);
    if (isNaN(year) || year < 1900 || year > 2100) {
      return NextResponse.json({ error: 'Invalid year value.' }, { status: 400 });
    }

    // The vendors' NEC box 1 for the year (1099 account mapping, as on the 1099 worksheet).
    const rows = await nec1099Recipients(ctx, year);
    const chosen = all ? rows : rows.filter((r) => r.vendorId === vendorId);

    if (chosen.length === 0) {
      return NextResponse.json(
        {
          error: all
            ? `No vendor gets a 1099-NEC for ${year}. ` +
              `A vendor needs to be marked as a 1099 vendor and its nonemployee compensation (NEC box 1 in your 1099 account mapping) must reach the 1099 threshold for that year (${threshold1099Label(year)}).`
            : 'This vendor has no 1099-NEC for this year. ' +
              `The vendor may not be marked as a 1099 vendor, its nonemployee compensation (NEC box 1 in your 1099 account mapping) may be below the 1099 threshold for that year (${threshold1099Label(year)}), ` +
              'or its payments map to a 1099-MISC box.',
          code: 'NOT_FOUND',
        },
        { status: 404 },
      );
    }

    // Payer block from Company Information (legal name, EIN, address) — a 1099 needs the payer's
    // TIN and address; the recipient's mailing address comes from the vendor.
    const payer = await payer1099Info(ctx);
    if (!payer) {
      return NextResponse.json({ error: 'Company not found.', code: 'NOT_FOUND' }, { status: 404 });
    }
    const addresses = await recipient1099Addresses(ctx, chosen.map((r) => r.vendorId));
    const forms = chosen.map((r) => ({
      company: { name: payer.name, addressLines: payer.addressLines, tin: payer.tin, phone: payer.phone },
      vendor:  { name: r.vendorName, taxId: r.taxId, addressLines: addresses.get(r.vendorId) ?? [] },
      year,
      nonemployeeComp: r.total,
    }));

    // Render the 1099-NEC PDF (one page per vendor).
    const pdfBytes = all ? await render1099NecPdfs(forms) : await render1099NecPdf(forms[0]);

    // Slice to owned ArrayBuffer (same pattern as invoice PDF route).
    const arrayBuf: ArrayBuffer = pdfBytes.buffer.slice(
      pdfBytes.byteOffset,
      pdfBytes.byteOffset + pdfBytes.byteLength,
    ) as ArrayBuffer;

    const vendorSlug = all
      ? 'all-vendors'
      : chosen[0].vendorName.replace(/\s+/g, '-').replace(/[^a-zA-Z0-9-]/g, '').toLowerCase();
    const filename = `1099-nec-${vendorSlug}-${year}.pdf`;

    return new NextResponse(arrayBuf, {
      status: 200,
      headers: {
        'Content-Type':        'application/pdf',
        'Content-Disposition': `inline; filename="${filename}"`,
        'Content-Length':      String(arrayBuf.byteLength),
      },
    });
  } catch (err) {
    return errorResponse(err);
  }
}
