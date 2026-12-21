// window.confirm / window.alert from the app's pages, shown as a native message box.
//
// The page asks with a synchronous IPC message (preload `dialogs`), because confirm() must return
// its answer before the page's code goes on. The box itself must NOT be the synchronous kind
// (dialog.showMessageBoxSync): that one stops the whole main process until it is closed, and the
// main process is where the company file lock's heartbeat and the multi-user proxy run. A confirm
// box left open for two minutes made the lock look abandoned to other computers, which could
// then open the file, and every other person's requests through the proxy waited behind it.
//
// showMessageBox (asynchronous) keeps the main process running. The page still waits: a
// synchronous IPC message is answered whenever `event.returnValue` is set, however much later.

/** Options for the box. */
function boxOptions(kind, raw) {
  const confirm = kind === 'confirm';
  return {
    type: confirm ? 'question' : 'info',
    buttons: confirm ? ['OK', 'Cancel'] : ['OK'],
    defaultId: 0,
    cancelId: confirm ? 1 : 0,
    noLink: true,
    title: 'Ironbooks',
    message: String(raw ?? '').slice(0, 4000),
  };
}

/**
 * Show the box over `win` (or on its own) and resolve true when OK was chosen. Never rejects: a
 * box that could not be shown counts as "no".
 */
async function showPageDialog(dialog, win, kind, raw) {
  try {
    const opts = boxOptions(kind, raw);
    const result = win ? await dialog.showMessageBox(win, opts) : await dialog.showMessageBox(opts);
    return Boolean(result) && result.response === 0;
  } catch {
    return false;
  }
}

/**
 * Answer the page's synchronous message once `answer` settles. The page is waiting on it, so an
 * answer is ALWAYS sent: `fallback` when the promise rejects.
 */
function replyWhenDone(event, answer, fallback) {
  const send = (value) => {
    try {
      event.returnValue = value;
    } catch {
      /* the page is gone */
    }
  };
  return Promise.resolve(answer).then(send, () => send(fallback));
}

module.exports = { boxOptions, showPageDialog, replyWhenDone };
