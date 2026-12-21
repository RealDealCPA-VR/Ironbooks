/**
 * confirm() / alert() in the desktop app (electron/pageDialog.js): the box must not stop the main
 * process, where the company file lock's heartbeat and the multi-user proxy run.
 */
import { describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { boxOptions, showPageDialog, replyWhenDone } = require('../electron/pageDialog.js');
const main = fs.readFileSync(path.resolve(__dirname, '..', 'electron', 'main.js'), 'utf8');

describe('page dialogs', () => {
  it('uses the box that keeps the main process running, and reads OK as yes only', async () => {
    const showMessageBoxSync = vi.fn(() => 0);
    const showMessageBox = vi.fn(async () => ({ response: 0 }));
    const dialog = { showMessageBox, showMessageBoxSync };
    const win = { id: 1 };
    expect(await showPageDialog(dialog, win, 'confirm', 'Delete it?')).toBe(true);
    expect(showMessageBox).toHaveBeenCalledWith(win, expect.objectContaining({ message: 'Delete it?', buttons: ['OK', 'Cancel'], cancelId: 1 }));
    showMessageBox.mockResolvedValueOnce({ response: 1 });
    expect(await showPageDialog(dialog, win, 'confirm', 'Delete it?')).toBe(false);
    // No window to attach to: still shown.
    expect(await showPageDialog(dialog, null, 'alert', 'Saved.')).toBe(true);
    expect(showMessageBox).toHaveBeenLastCalledWith(expect.objectContaining({ buttons: ['OK'], type: 'info' }));
    // A box that cannot be shown is a "no", not an error.
    showMessageBox.mockRejectedValueOnce(new Error('window closed'));
    expect(await showPageDialog(dialog, win, 'confirm', 'x')).toBe(false);
    expect(showMessageBoxSync).not.toHaveBeenCalled();
    expect(boxOptions('confirm', 'x'.repeat(5000)).message).toHaveLength(4000);
  });

  it('the main process goes on while the box is open, and the page is answered when it closes', async () => {
    let close: (r: { response: number }) => void = () => {};
    const dialog = { showMessageBox: vi.fn(() => new Promise<{ response: number }>((r) => (close = r))) };
    const event: { returnValue?: unknown } = {};
    const done = replyWhenDone(event, showPageDialog(dialog, {}, 'confirm', 'Sure?'), false);
    // The box is open. Timers of the main process (the lock heartbeat) still run.
    const beat = vi.fn();
    await new Promise<void>((r) => setTimeout(() => (beat(), r()), 5));
    expect(beat).toHaveBeenCalledTimes(1);
    expect('returnValue' in event).toBe(false);
    close({ response: 0 });
    await done;
    expect(event.returnValue).toBe(true);
  });

  it('the page always gets an answer', async () => {
    const event: { returnValue?: unknown } = {};
    await replyWhenDone(event, Promise.reject(new Error('boom')), false);
    expect(event.returnValue).toBe(false);
    // A page that is gone (setting the answer throws) does not take the main process down.
    const gone = Object.defineProperty({}, 'returnValue', {
      set() {
        throw new Error('Object has been destroyed');
      },
    });
    await expect(replyWhenDone(gone, Promise.resolve(true), false)).resolves.toBeUndefined();
  });

  it('the main process shows page dialogs through it, never with the blocking box', () => {
    expect(main).toContain("require('./pageDialog')");
    expect(main).not.toMatch(/dialog\.showMessageBoxSync\(/);
    for (const channel of ['dialog:confirm-sync', 'dialog:alert-sync']) {
      const at = main.indexOf(`ipcMain.on('${channel}'`);
      expect(at, channel).toBeGreaterThan(0);
      expect(main.slice(at, at + 500), channel).toContain('replyWhenDone(');
    }
  });
});
