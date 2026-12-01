/**
 * Checks an uploaded logo before it is stored: PNG or JPEG only (the two formats pdf-lib embeds),
 * 2 MB at most, and really an image of that kind (the first bytes are read, not the claimed type).
 * Shared by form-template logos (lib/services/formTemplates.ts) and the company brand logo
 * (lib/services/branding.ts). Pure: no database, no pdf-lib.
 */
export const LOGO_MAX_BYTES = 2 * 1024 * 1024;

export type LogoProblem = 'type' | 'empty' | 'size' | 'unreadable';

export const LOGO_MESSAGES: Record<LogoProblem, string> = {
  type: 'The logo must be a PNG or JPEG image.',
  empty: 'The logo file is empty.',
  size: 'The logo must be 2 MB or smaller.',
  unreadable: 'The logo file is not a readable PNG or JPEG image.',
};

export interface CheckedLogo {
  mimeType: 'image/png' | 'image/jpeg';
  /** A name to store it under when the upload had none. */
  defaultName: string;
  bytes: Buffer;
}

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47]);

export function checkLogoUpload(input: { mimeType?: string | null; base64?: string | null }): CheckedLogo | LogoProblem {
  const mime = (input.mimeType || '').toLowerCase();
  if (mime !== 'image/png' && mime !== 'image/jpeg' && mime !== 'image/jpg') return 'type';
  const bytes = Buffer.from(input.base64 || '', 'base64');
  if (bytes.length === 0) return 'empty';
  if (bytes.length > LOGO_MAX_BYTES) return 'size';
  const isPng = bytes.subarray(0, 4).equals(PNG_MAGIC);
  const isJpg = bytes[0] === 0xff && bytes[1] === 0xd8;
  if (!isPng && !isJpg) return 'unreadable';
  return isPng
    ? { mimeType: 'image/png', defaultName: 'logo.png', bytes }
    : { mimeType: 'image/jpeg', defaultName: 'logo.jpg', bytes };
}
