/**
 * The file of a restore or open: the request body, or a file on this computer that the desktop shell
 * named with a signed ticket (electron/localFileTicket.js) in the LOCAL_FILE_HEADER header.
 *
 * Next.js cuts every request body off at MAX_REQUEST_BODY_MB (lib/net/requestBody.ts), so a
 * backup, portable company file or Accountant's Copy larger than that could be made but never
 * opened. Opened from the desktop app's File menu (or double-clicked), it is now read from disk
 * here instead, up to MAX_LOCAL_FILE_BYTES. Only the shell can sign a ticket (the per-launch
 * BKA_FILE_TICKET_SECRET it gives this server in its environment; `next dev`, which the shell did
 * not start, has none and accepts no ticket), and a ticket is honoured only for the shell itself or
 * the Ironbooks window on this computer, never through multi-user hosting.
 */
import fs from 'node:fs';
import path from 'node:path';
import { ServiceError } from '@/lib/services/errors';
import ticket from '@/electron/localFileTicket';
import { LOCAL_FILE_HEADER, readUpload } from './requestBody';
import { isInternalRequest } from './internalToken';
import { originFromHeaders } from './requestInfo';

/**
 * The largest file read from disk: Node reads a file into memory only up to 2 GiB (fs.readFile),
 * and restoring or opening one works in memory (adm-zip).
 */
export const MAX_LOCAL_FILE_BYTES = 2 ** 31 - 1;

const gb = (bytes: number) => `${(bytes / 1024 ** 3).toFixed(1)} GB`;

/** The file named by the request's ticket, or the request body when it has none. */
export async function readUploadOrLocalFile(req: Request, what = 'file'): Promise<Buffer> {
  const given = req.headers.get(LOCAL_FILE_HEADER);
  if (!given) return readUpload(req, what);
  if (!isInternalRequest(req) && originFromHeaders(req.headers).remote) {
    throw new ServiceError('FORBIDDEN', `A ${what} on the computer that holds the company file can only be opened in Ironbooks there.`);
  }
  const named = ticket.readTicket(process.env.BKA_FILE_TICKET_SECRET, given);
  if (!named) {
    throw new ServiceError('VALIDATION', `This ${what} was chosen too long ago, or before Ironbooks was restarted. Choose it again.`);
  }
  const name = path.basename(named.path);
  let st: fs.Stats;
  try {
    st = await fs.promises.stat(named.path);
  } catch {
    throw new ServiceError('NOT_FOUND', `${name} is no longer where it was chosen. Choose it again.`);
  }
  if (!st.isFile() || st.size !== named.size || Math.floor(st.mtimeMs) !== named.mtimeMs) {
    throw new ServiceError('CONFLICT', `${name} changed after it was chosen. Choose it again.`);
  }
  if (st.size > MAX_LOCAL_FILE_BYTES) {
    throw new ServiceError('VALIDATION', `${name} is ${gb(st.size)}. Ironbooks can open a ${what} of up to 2 GB.`);
  }
  return fs.promises.readFile(named.path);
}
