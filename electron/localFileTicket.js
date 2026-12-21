'use strict';
/**
 * A file on this computer handed to the app server by name instead of by its bytes.
 *
 * Every request body passes through the middleware, for which Next.js copies it and cuts it off at
 * MAX_REQUEST_BODY_MB (lib/net/requestBody.ts). A backup, portable company file or Accountant's
 * Copy larger than that could be made but never opened. The desktop shell, which picked the file
 * (in a native dialog, or the file Windows handed it), gives instead a ticket naming it, and the
 * server reads the file from disk (lib/net/localFile.ts). The ticket is:
 *  - signed with a per-launch key the shell gives its own servers in their environment
 *    (BKA_FILE_TICKET_SECRET, electron/main.js fileTicket), so nothing else (a web page, another
 *    computer, the page itself) can name a file of its choosing;
 *  - tied to the file's size and modification time, so a file changed after it was chosen is
 *    refused rather than restored unseen;
 *  - good for a few hours, and only for this launch (a new launch has a new secret).
 */
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

/** The request header that carries a ticket. lib/net/requestBody.ts LOCAL_FILE_HEADER is the same. */
const LOCAL_FILE_HEADER = 'x-ironbooks-local-file';
/** How long a ticket stays good: a restore preview may wait while the person reads it. */
const TICKET_TTL_MS = 12 * 60 * 60 * 1000;
/** Longest ticket read (a path is at most a few thousand characters). */
const MAX_TICKET_LENGTH = 16 * 1024;

function signature(secret, payload) {
  return crypto.createHmac('sha256', String(secret)).update(`ironbooks-local-file\n${payload}`).digest('base64url');
}

/** A ticket for the file at `filePath`, as it is now. Throws when it is not there. */
function makeTicket(secret, filePath, { now = Date.now(), ttlMs = TICKET_TTL_MS } = {}) {
  if (!secret) throw new Error('This window cannot hand a file to the app server.');
  const abs = path.resolve(String(filePath));
  const st = fs.statSync(abs);
  if (!st.isFile()) throw new Error(`${path.basename(abs)} is not a file.`);
  const payload = Buffer.from(JSON.stringify({ p: abs, s: st.size, m: Math.floor(st.mtimeMs), e: now + ttlMs }), 'utf8').toString('base64url');
  return `v1.${payload}.${signature(secret, payload)}`;
}

/**
 * The file a ticket names ({ path, size, mtimeMs }), or null when the ticket was not signed with
 * `secret`, is damaged or has expired.
 */
function readTicket(secret, ticket, { now = Date.now() } = {}) {
  if (!secret || typeof ticket !== 'string' || ticket.length > MAX_TICKET_LENGTH) return null;
  const parts = ticket.split('.');
  if (parts.length !== 3 || parts[0] !== 'v1') return null;
  const expected = Buffer.from(signature(secret, parts[1]));
  const given = Buffer.from(parts[2]);
  if (expected.length !== given.length || !crypto.timingSafeEqual(expected, given)) return null;
  let d;
  try {
    d = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  if (!d || typeof d.p !== 'string' || !path.isAbsolute(d.p)) return null;
  if (![d.s, d.m, d.e].every((n) => typeof n === 'number' && Number.isFinite(n))) return null;
  if (now > d.e) return null;
  return { path: d.p, size: d.s, mtimeMs: d.m };
}

/** The first `bytes` bytes of a file (enough to tell a password-protected one, fileCrypto.isPasswordSealed). */
function readHead(filePath, bytes = 64) {
  const fd = fs.openSync(filePath, 'r');
  try {
    const buf = Buffer.alloc(bytes);
    const got = fs.readSync(fd, buf, 0, bytes, 0);
    return buf.subarray(0, got);
  } finally {
    fs.closeSync(fd);
  }
}

module.exports = { LOCAL_FILE_HEADER, TICKET_TTL_MS, makeTicket, readTicket, readHead };
