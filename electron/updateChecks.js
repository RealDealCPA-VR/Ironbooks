'use strict';
/**
 * Update checks in the desktop shell (electron/main.js): the parts that decide something, kept
 * here so they can be tested without starting Electron.
 *
 * Update checks contact the release feed, so they follow the open company file's Privacy &
 * Network settings (GET /api/network-policy/check?purpose=updates). Two cases had no answer:
 *  - a company file protected with passwords starts sealed: its settings are inside books nobody
 *    has opened yet, so the server cannot decide. The launch-time check waits for the sign-in
 *    instead of being dropped until the next check four hours later;
 *  - with no company file open (the No Company Open window, where a file refused as made by a
 *    newer version leaves the person) there are no settings to follow at all. The app does not
 *    contact the feed itself then: Help > Check for Updates offers the download page, which opens
 *    in the person's own browser only if they choose it.
 */

const NOT_ALLOWED = 'Update checks are not allowed right now.';

/**
 * The shell's reading of the server's answer about update checks. `ok` is the response's ok flag,
 * `body` its JSON (null when there was none). `afterSignIn` is true when the company file is
 * protected and nobody has signed in yet: ask again once someone has.
 */
function policyFromAnswer(ok, body) {
  const d = ok && body && typeof body === 'object' ? body : null;
  if (d && d.allowed === true) return { allowed: true, reason: '', afterSignIn: false };
  return {
    allowed: false,
    reason: (d && typeof d.reason === 'string' && d.reason) || NOT_ALLOWED,
    afterSignIn: Boolean(d && d.sealed === true),
  };
}

/**
 * The page where the latest version can be downloaded, from the release feed's address
 * (main.js updateFeedUrl): a GitHub feed's newest release, else the feed's own address.
 */
function downloadPageUrl(feedUrl) {
  const url = String(feedUrl || '');
  if (/^https:\/\/github\.com\/[^/]+\/[^/]+\/releases\/?$/i.test(url)) return `${url.replace(/\/$/, '')}/latest`;
  return url;
}

/** The question Help > Check for Updates asks when no company file is open. */
function noCompanyOpenDialog(version) {
  return {
    noLink: true,
    type: 'info',
    message: 'Open a company file to check for updates here',
    detail:
      `You have Ironbooks ${version}. With no company file open, Ironbooks does not check for updates by itself: ` +
      "update checks follow the open company file's Privacy & Network settings.\n\n" +
      'You can see the latest version, and download it, on the download page in your browser.',
    buttons: ['Open the Download Page', 'Cancel'],
    defaultId: 0,
    cancelId: 1,
  };
}

module.exports = { NOT_ALLOWED, policyFromAnswer, downloadPageUrl, noCompanyOpenDialog };
