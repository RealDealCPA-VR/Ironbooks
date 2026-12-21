/**
 * How large a request body may be, and reading one whole.
 *
 * Next.js copies every request body for the middleware (middleware.ts runs on every /api route)
 * and gives the route only the first `experimental.middlewareClientMaxBodySize` bytes of it. The
 * default is 10 MB, which cut off backups being restored, QuickBooks files and attachments: the
 * route got the first 10 MB and reported a damaged file. next.config.js sets that limit to
 * MAX_REQUEST_BODY_MB (lib/net/requestBody.test.ts keeps the two the same, and above every upload
 * limit the app has).
 */
import { ServiceError } from '@/lib/services/errors';

/**
 * The most a single request may carry. Keep next.config.js `middlewareClientMaxBodySize` and the
 * multi-user proxy's `BODY_LIMITS.max` (electron/hosting.js) equal: test/hostingBodyLimit.test.ts
 * checks the proxy. Next copies a body this large into memory before any sign-in check, so the
 * proxy also holds back a body over 1 MB from another computer until it has signed in.
 */
export const MAX_REQUEST_BODY_MB = 256;
export const MAX_REQUEST_BODY_BYTES = MAX_REQUEST_BODY_MB * 1024 * 1024;

/**
 * A larger backup, portable company file or Accountant's Copy on the computer running the server is
 * named instead of sent: the desktop shell gives a signed ticket for it in this header, and the
 * server reads the file from disk (lib/net/localFile.ts; electron/localFileTicket.js uses the same
 * name). Kept here, in a module the pages can import, for the Back Up and Restore page.
 */
export const LOCAL_FILE_HEADER = 'x-ironbooks-local-file';

/**
 * What to say when a file is too large to be sent from a page: the desktop app opens such a file
 * from the File menu, which names it to the server instead of sending it.
 */
export function tooLargeToSendText(what: string): string {
  return (
    `A ${what} over ${MAX_REQUEST_BODY_MB} MB cannot be sent from this page. ` +
    `In the desktop app on the computer that holds the company file, open it with File > Open or Restore Company instead.`
  );
}

const mb = (bytes: number) => `${(bytes / (1024 * 1024)).toFixed(1)} MB`;

/**
 * The whole body of an upload. A body that arrived shorter than the request said it was (cut off
 * at the limit above) is refused with words that say so: a cut-off backup otherwise reads as
 * "this file is damaged", which it is not.
 */
export async function readUpload(req: Request, what = 'file'): Promise<Buffer> {
  const bytes = Buffer.from(await req.arrayBuffer());
  const declared = Number(req.headers.get('content-length') ?? '');
  if (Number.isFinite(declared) && declared > bytes.length) {
    throw new ServiceError(
      'VALIDATION',
      `Only part of this ${what} arrived (${mb(bytes.length)} of ${mb(declared)}). ` +
        `A ${what} over ${MAX_REQUEST_BODY_MB} MB cannot be sent this way. The ${what} itself is not damaged.`,
    );
  }
  return bytes;
}
