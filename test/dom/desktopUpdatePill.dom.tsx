// DOM tests for the bottom-left desktop update pill in components/DesktopBridge.tsx.
import * as React from 'react';
import DesktopBridge, { type UpdateState } from '@/components/DesktopBridge';
import { closeRisk } from '@/components/LeaveGuard';
import { mightLoseWork } from '@/lib/shortcuts';
import { Toaster } from '@/components/ui';
import { $, button, check, click, domTest, equal, mount, press, runDomTests, settle, stubFetch, textOf, unmount, until } from './kit';

interface MockBookkeeperControl {
  emitUpdate: (state: UpdateState) => void;
  downloadCalls: () => number;
  quitCalls: () => number;
  setDownloadResult: (v: boolean) => void;
  setQuitResult: (v: boolean | 'cancelled') => void;
}

function clearBookkeeper() {
  delete (window as unknown as { bookkeeper?: unknown }).bookkeeper;
}

function installMockBookkeeper(initial: UpdateState = { state: 'idle' }): MockBookkeeperControl {
  let listener: ((s: UpdateState) => void) | null = null;
  let downloads = 0;
  let quits = 0;
  let downloadResult = true;
  let quitResult: boolean | 'cancelled' = true;

  (window as unknown as { bookkeeper: unknown }).bookkeeper = {
    isDesktop: true,
    onMenu: () => () => {},
    onNavigate: () => () => {},
    spellcheck: { setEnabled: async () => true },
    quitAndInstall: async () => {
      quits++;
      return quitResult;
    },
    updates: {
      status: async () => initial,
      onChange: (cb: (s: UpdateState) => void) => {
        listener = cb;
        return () => {
          if (listener === cb) listener = null;
        };
      },
      download: async () => {
        downloads++;
        return downloadResult;
      },
    },
  };

  return {
    emitUpdate: (state: UpdateState) => {
      listener?.(state);
    },
    downloadCalls: () => downloads,
    quitCalls: () => quits,
    setDownloadResult: (v: boolean) => {
      downloadResult = v;
    },
    setQuitResult: (v: boolean | 'cancelled') => {
      quitResult = v;
    },
  };
}

function stubPrefs() {
  stubFetch({
    'GET /api/preferences/my': { spellCheckEnabled: true, showRemindersAtStartup: false },
  });
}

function pillButton(): HTMLButtonElement | null {
  return $<HTMLButtonElement>('button[aria-haspopup="dialog"]');
}

// ---------------------------------------------------------------------------
// Hidden outside Electron & for idle / checking / none
// ---------------------------------------------------------------------------

domTest('renders nothing outside Electron and nothing for idle, checking, or none states', async () => {
  clearBookkeeper();
  await mount(<DesktopBridge />);
  check(!pillButton(), 'no pill outside Electron');
  check(!$('[role="dialog"]'), 'no popover outside Electron');
  check(!$('style[data-update-pill-clearance]'), 'no sidebar clearance style outside Electron');

  stubPrefs();
  const ctrl = installMockBookkeeper({ state: 'idle' });
  await mount(<DesktopBridge />);
  check(!pillButton(), 'no pill in idle state');
  check(!$('style[data-update-pill-clearance]'), 'no sidebar clearance style in idle state');

  for (const state of ['checking', 'none'] as const) {
    ctrl.emitUpdate({ state });
    await settle();
    check(!pillButton(), `no pill in ${state} state`);
    check(!$('[role="dialog"]'), `no popover in ${state} state`);
    check(!$('style[data-update-pill-clearance]'), `no sidebar clearance style in ${state} state`);
  }
  clearBookkeeper();
});

// ---------------------------------------------------------------------------
// Full lifecycle: collapsed pill -> expand -> download -> progress -> ready -> restart
// ---------------------------------------------------------------------------

domTest('starts collapsed as a small bottom-left pill and drives download -> ready -> restart', async () => {
  stubPrefs();
  const ctrl = installMockBookkeeper({ state: 'available', version: '1.10.2' });
  await mount(
    <>
      <aside data-shell-chrome="" style={{ paddingBottom: '12px' }}>
        Sidebar
      </aside>
      <Toaster />
      <DesktopBridge />
    </>,
  );

  const pill = await until(() => pillButton(), 'the bottom-left update pill');
  equal(textOf(pill), 'Update v1.10.2', 'pill label for available update');
  equal(pill.getAttribute('aria-expanded'), 'false', 'collapsed by default');
  equal(pill.getAttribute('aria-haspopup'), 'dialog', 'declares dialog popup');
  check(
    pill.className.includes('bg-white') &&
      pill.className.includes('hover:bg-slate-50') &&
      !pill.className.includes('hover:bg-electric/'),
    'info pill keeps an opaque hover surface',
  );
  check(!$('[role="dialog"]'), 'popover is hidden while collapsed');
  check($('style[data-update-pill-clearance]'), 'sidebar clearance style injected while pill is visible');
  const aside = $('aside[data-shell-chrome]')!;
  equal(getComputedStyle(aside).paddingBottom, '52px', 'sidebar bottom padding lifts above the pill (3.25rem)');

  const wrapper = pill.parentElement;
  check(wrapper, 'pill wrapper exists');
  check(wrapper.className.includes('fixed'), 'fixed positioning');
  check(wrapper.className.includes('bottom-3') && wrapper.className.includes('left-3'), 'bottom-left anchor');
  check(wrapper.className.includes('print-hidden'), 'hidden on print');
  check(wrapper.hasAttribute('data-no-leave-guard'), 'opted out of LeaveGuard');

  // Click the pill to expand the popover.
  await click(pill, 'update pill');
  equal(pill.getAttribute('aria-expanded'), 'true', 'expanded after click');
  const dialog = await until(() => $('[role="dialog"]'), 'expanded update popover');
  equal(dialog.getAttribute('aria-label'), 'Update available', 'dialog label');
  check(textOf(dialog).includes('Ironbooks 1.10.2'), 'popover mentions new version');
  check(!closeRisk(), 'expanded update popover never triggers LeaveGuard closeRisk');
  check(!mightLoseWork(dialog), 'expanded update popover never triggers mightLoseWork');

  // Click "Download & install" -> invokes updates.download().
  await click(button('Download & install', dialog), 'Download & install');
  equal(ctrl.downloadCalls(), 1, 'updates.download called once');

  // Downloading progress updates both the pill and the popover progressbar.
  ctrl.emitUpdate({ state: 'downloading', version: '1.10.2', percent: 47.4 });
  await settle();
  equal(textOf(pillButton()), 'Updating… 47%', 'pill shows rounded download percent');
  const bar = $('[role="progressbar"]', dialog);
  check(bar, 'progressbar visible while downloading');
  equal(bar.getAttribute('aria-valuenow'), '47', 'progressbar aria-valuenow matches percent');
  check(!button('Download & install', dialog), 'download button hidden while downloading');

  // Ready state updates pill to actionable style and shows "Restart & install now".
  ctrl.emitUpdate({ state: 'ready', version: '1.10.2' });
  await settle();
  const readyPill = pillButton()!;
  equal(textOf(readyPill), 'Restart to update', 'pill label when update is ready');
  check(readyPill.className.includes('bg-electric') && readyPill.className.includes('text-white'), 'ready pill uses accent fill');
  equal(dialog.getAttribute('aria-label'), 'Update ready', 'dialog title updates to Update ready');

  // If quitAndInstall returns 'cancelled' (user kept an open form), UI recovers cleanly.
  ctrl.setQuitResult('cancelled');
  await click(button('Restart & install now', dialog), 'Restart & install now');
  equal(ctrl.quitCalls(), 1, 'quitAndInstall called once');
  check(!button('Later', dialog)!.disabled, 'Later is enabled again after cancelled install');

  // Returning to 'none' clears popover, pill, and sidebar clearance style.
  ctrl.emitUpdate({ state: 'none' });
  await settle();
  check(!pillButton(), 'pill hides when state resets to none');
  check(!$('[role="dialog"]'), 'popover hides when state resets to none');
  check(!$('style[data-update-pill-clearance]'), 'sidebar clearance style removed when pill hides');
  equal(getComputedStyle(aside).paddingBottom, '12px', 'sidebar bottom padding restored when pill hides');

  // Re-show and unmount: clearance style is also cleaned up on unmount.
  ctrl.emitUpdate({ state: 'available', version: '1.10.2' });
  await until(() => $('style[data-update-pill-clearance]'), 'sidebar clearance style re-injected');
  await unmount();
  check(!$('style[data-update-pill-clearance]'), 'sidebar clearance style cleaned up on unmount');
  clearBookkeeper();
});

// ---------------------------------------------------------------------------
// Collapsing via Later, close button, Escape (with defaultPrevented + stopPropagation), outside click, and pill toggle
// ---------------------------------------------------------------------------

domTest('collapses back into the pill via Later, close button, Escape, outside click, and pill click', async () => {
  stubPrefs();
  installMockBookkeeper({ state: 'available', version: '1.10.2' });
  await mount(
    <div>
      <button id="outside-target" type="button">
        Outside
      </button>
      <DesktopBridge />
    </div>,
  );

  const pill = await until(() => pillButton(), 'update pill');

  // 1. Later collapses back to the pill.
  await click(pill, 'open pill');
  check($('[role="dialog"]'), 'popover opens');
  await click(button('Later'), 'Later');
  check(!$('[role="dialog"]'), 'Later collapses popover');
  equal(pill.getAttribute('aria-expanded'), 'false', 'aria-expanded false after Later');
  check(pillButton(), 'pill remains visible after Later');

  // 2. Close (×) button collapses back to the pill.
  await click(pill, 're-open pill');
  await click(button('Close update details'), 'Close update details');
  check(!$('[role="dialog"]'), 'close button collapses popover');
  equal(pill.getAttribute('aria-expanded'), 'false', 'aria-expanded false after close button');

  // 3. Escape respects e.defaultPrevented and stops propagation to window listeners.
  await click(pill, 'open pill for Escape');
  const blockEsc = (e: KeyboardEvent) => {
    if (e.key === 'Escape') e.preventDefault();
  };
  document.addEventListener('keydown', blockEsc, true);
  await press('Escape');
  document.removeEventListener('keydown', blockEsc, true);
  check($('[role="dialog"]'), 'popover stays open when Escape was already defaultPrevented');

  let windowSawEsc = 0;
  const onWinKey = (e: KeyboardEvent) => {
    if (e.key === 'Escape') windowSawEsc++;
  };
  window.addEventListener('keydown', onWinKey);
  await press('Escape');
  window.removeEventListener('keydown', onWinKey);
  check(!$('[role="dialog"]'), 'real Escape collapses popover');
  equal(windowSawEsc, 0, 'Escape propagation stopped before window listeners');
  equal(pill.getAttribute('aria-expanded'), 'false', 'aria-expanded false after Escape');

  // 4. Clicking outside collapses back to the pill.
  await click(pill, 'open pill for outside click');
  check($('[role="dialog"]'), 'popover open before outside click');
  await click($('#outside-target'), 'outside target');
  check(!$('[role="dialog"]'), 'outside click collapses popover');
  equal(pill.getAttribute('aria-expanded'), 'false', 'aria-expanded false after outside click');

  // 5. Clicking the pill itself toggles closed.
  await click(pill, 'open pill for toggle');
  check($('[role="dialog"]'), 'popover open before pill toggle');
  await click(pill, 'toggle pill closed');
  check(!$('[role="dialog"]'), 'clicking pill again collapses popover');
  equal(pill.getAttribute('aria-expanded'), 'false', 'aria-expanded false after pill toggle');

  clearBookkeeper();
});

// ---------------------------------------------------------------------------
// reshow: true auto-expands & error / versionless states
// ---------------------------------------------------------------------------

domTest('auto-expands on reshow: true and handles error and versionless states', async () => {
  stubPrefs();
  const ctrl = installMockBookkeeper({ state: 'available' });
  await mount(<DesktopBridge />);

  const pill = await until(() => pillButton(), 'versionless available pill');
  equal(textOf(pill), 'Update available', 'fallback label when version is omitted');
  check(!$('[role="dialog"]'), 'collapsed initially');

  // Help > Check for Updates re-sends state with reshow: true -> auto-expands.
  ctrl.emitUpdate({ state: 'available', version: '1.10.2', reshow: true });
  await settle();
  equal(textOf(pillButton()), 'Update v1.10.2', 'pill updates version label');
  equal(pillButton()!.getAttribute('aria-expanded'), 'true', 'reshow auto-expands popover');
  check($('[role="dialog"]'), 'popover visible on reshow');

  // Collapse via Later, then verify reshow expands again.
  await click(button('Later'), 'Later');
  check(!$('[role="dialog"]'), 'collapsed after Later');
  ctrl.emitUpdate({ state: 'available', version: '1.10.2', reshow: true });
  await settle();
  check($('[role="dialog"]'), 'second reshow expands again');

  // Error state renders error pill and Try again button.
  ctrl.emitUpdate({ state: 'error', version: '1.10.2', message: 'Connection reset' });
  await settle();
  const errPill = pillButton()!;
  equal(textOf(errPill), 'Update failed', 'error pill label');
  check(
    errPill.className.includes('border-red-300') &&
      errPill.className.includes('bg-red-50') &&
      errPill.className.includes('text-red-700'),
    'error pill uses auto-inverting red tokens',
  );
  const dialog = $('[role="dialog"]')!;
  check(textOf(dialog).includes('Connection reset'), 'error message shown in popover');
  await click(button('Try again', dialog), 'Try again');
  equal(ctrl.downloadCalls(), 1, 'Try again calls updates.download()');

  clearBookkeeper();
});

runDomTests();
