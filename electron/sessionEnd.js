// Windows log-off, restart and shutdown, for the company file open in this window.
//
// Windows first asks every program whether the session may end (WM_QUERYENDSESSION: the
// BrowserWindow event 'query-session-end'), then says that it is ending (WM_ENDSESSION:
// 'session-end') and ends the process soon after. Neither runs the quit path (before-quit in
// electron/main.js), which saves the working copy into the company file and releases its lock.
// Without these handlers a log-off left the lock behind and the last changes only in the working
// copy on this computer.
//
//  - query-session-end: while there is a company file to save and release (holdSessionEnd), the
//    window holds the session end up (Windows then names Ironbooks as the app keeping it from
//    signing out or shutting down) and quits the usual way. Once the file is saved and released the
//    app exits, and Windows goes on by itself.
//  - session-end: Windows ends the session anyway (the person chose "Shut down anyway", or the
//    shutdown is forced). The save cannot finish in the time left, so the lock is left saying that
//    the file holds changes not saved yet (leaveLockAtSessionEnd), as Close Anyway leaves it: whoever
//    opens the file next is told that the changes may still be on this computer, and opening it here
//    again saves them from the working copy, which stays.
//
// Pure Node so it can be unit-tested (test/sessionEnd.gf-B230.test.ts).
'use strict';

/**
 * Hold up the end of the Windows session? Only while the quit still has a company file to save and
 * release: one open here and not yet saved and released (`quitDone` is the shell's
 * quittingAfterBackup), or one being opened or closed right now (the quit waits for that, then
 * saves). Never for a file another computer took over (nothing of ours to save into it or release),
 * a company folder or a connection to a file another computer hosts: for those the quit only stops
 * the server, which the end of the session does as well.
 */
function holdSessionEnd(state) {
  const s = state || {};
  if (s.quitDone) return false;
  if (s.opening || s.closing) return true;
  return Boolean(s.companyFileOpen && !s.lockLost);
}

/**
 * The session ends now. Synchronous, because nothing asynchronous finishes in the time Windows
 * leaves: when the company file's lock is still ours, it is marked as holding changes not saved yet,
 * since the earliest time known (what the last heartbeat recorded, otherwise now). A lock released
 * already (the save finished) or taken over by another computer is left alone and never re-created.
 * Returns 'marked', 'not-held', 'failed' (the lock could not be written: it still goes stale) or
 * 'none' (no company file of ours is open).
 */
function leaveLockAtSessionEnd(companyLock, openFile, now = new Date()) {
  if (!openFile || openFile.lost || !openFile.lock) return 'none';
  try {
    const held = companyLock.checkHeld(openFile.lock);
    if (!held || !held.held) return 'not-held';
    const since = (held.owner && held.owner.unsavedSince) || now.toISOString();
    const beat = companyLock.heartbeat(openFile.lock, { unsavedSince: since });
    if (beat && beat.lost) return 'not-held';
    return beat && beat.error ? 'failed' : 'marked';
  } catch {
    return 'failed';
  }
}

module.exports = { holdSessionEnd, leaveLockAtSessionEnd };
