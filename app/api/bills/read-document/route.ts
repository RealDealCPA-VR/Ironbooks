/**
 * POST /api/bills/read-document — multipart/form-data `file`: a vendor's bill as a PDF or photo
 * (JPG, PNG, WebP). Reads it (PDF text / offline OCR / the company's local vision model, then the
 * company's AI on the text when one is set up) and answers what Enter Bills should be filled with:
 * vendor match, bill #, dates, terms and lines with suggested accounts. Nothing is saved; the
 * person reviews the bill and saves it, and the form attaches the file to it.
 */
import { NextRequest, NextResponse } from 'next/server';
import { getServerContext } from '@/lib/context';
import { routeError } from '@/lib/routeErrors';
import { RECEIPT_MAX_BYTES } from '@/lib/receipts/files';
import { readDocument } from '@/lib/services/documentCapture';
import { readUploadedFile } from '@/app/api/receipts/_upload';

export async function POST(req: NextRequest) {
  try {
    const ctx = await getServerContext();
    const file = await readUploadedFile(req, RECEIPT_MAX_BYTES);
    if (!file.ok) return file.response;
    const reading = await readDocument(ctx, { kind: 'bill', filename: file.filename, bytes: file.bytes });
    return NextResponse.json({ reading });
  } catch (err) {
    return routeError(err, 'POST /api/bills/read-document');
  }
}
