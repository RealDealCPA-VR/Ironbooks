/**
 * Bottom-left desktop update pill (components/DesktopBridge.tsx):
 *  - Pure state metadata helper (`updatePillMeta`) for all Electron updater states
 *  - Dark-mode auto-inverting theme token compliance (no inert `dark:*`, no `emerald-\d+`,
 *    no un-remapped palette scales)
 *  - Anchoring, print hiding, LeaveGuard opt-out, and IPC wiring preservation
 */
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { updatePillMeta, type UpdateState } from '../components/DesktopBridge';

const BRIDGE_PATH = path.resolve(__dirname, '..', 'components', 'DesktopBridge.tsx');
const bridgeSource = fs.readFileSync(BRIDGE_PATH, 'utf8').replace(/\r\n/g, '\n');

describe('updatePillMeta', () => {
  it('stays hidden for idle, checking, and none states', () => {
    for (const state of ['idle', 'checking', 'none'] as const) {
      expect(updatePillMeta({ state }, '1.10.1')).toEqual({
        visible: false,
        label: '',
        title: '',
        body: '',
        tone: 'info',
      });
    }
  });

  it('formats available state with and without version / current version', () => {
    expect(updatePillMeta({ state: 'available', version: '1.10.2' }, '1.10.1')).toEqual({
      visible: true,
      label: 'Update v1.10.2',
      title: 'Update available',
      body: 'Ironbooks 1.10.2 is available (you have 1.10.1). Download and install it now?',
      tone: 'info',
    });

    expect(updatePillMeta({ state: 'available', version: '1.10.2' }, '')).toEqual({
      visible: true,
      label: 'Update v1.10.2',
      title: 'Update available',
      body: 'Ironbooks 1.10.2 is available. Download and install it now?',
      tone: 'info',
    });

    expect(updatePillMeta({ state: 'available' }, '')).toEqual({
      visible: true,
      label: 'Update available',
      title: 'Update available',
      body: 'A new version of Ironbooks is available. Download and install it now?',
      tone: 'info',
    });

    expect(updatePillMeta({ state: 'available', version: '   ' }, '')).toMatchObject({
      visible: true,
      label: 'Update available',
      body: 'A new version of Ironbooks is available. Download and install it now?',
    });
  });

  it('formats downloading state with rounded & clamped progress', () => {
    expect(updatePillMeta({ state: 'downloading', version: '1.10.2', percent: 42.6 })).toEqual({
      visible: true,
      label: 'Updating… 43%',
      title: 'Downloading update…',
      body: 'Ironbooks 1.10.2 is downloading. You can keep working.',
      tone: 'info',
    });

    expect(updatePillMeta({ state: 'downloading' }).label).toBe('Updating… 0%');
    expect(updatePillMeta({ state: 'downloading', percent: -12 }).label).toBe('Updating… 0%');
    expect(updatePillMeta({ state: 'downloading', percent: 140 }).label).toBe('Updating… 100%');
    expect(updatePillMeta({ state: 'downloading', percent: Number.NaN }).label).toBe('Updating… 0%');
  });

  it('formats ready state with actionable restart pill metadata', () => {
    expect(updatePillMeta({ state: 'ready', version: '1.10.2' })).toEqual({
      visible: true,
      label: 'Restart to update',
      title: 'Update ready',
      body: 'Ironbooks 1.10.2 has been downloaded. Restart now, or it installs the next time you close the app.',
      tone: 'ready',
    });
  });

  it('formats error state with and without an error detail message', () => {
    expect(updatePillMeta({ state: 'error', version: '1.10.2', message: 'Network timeout' })).toEqual({
      visible: true,
      label: 'Update failed',
      title: 'Update failed',
      body: 'Ironbooks 1.10.2 could not be downloaded: Network timeout',
      tone: 'error',
    });

    const fallback: UpdateState = { state: 'error' };
    expect(updatePillMeta(fallback)).toEqual({
      visible: true,
      label: 'Update failed',
      title: 'Update failed',
      body: 'A new version of Ironbooks could not be downloaded.',
      tone: 'error',
    });
  });
});

describe('DesktopBridge bottom-left update pill contracts & theme hygiene', () => {
  it('anchors at bottom-left, reserves sidebar clearance, hides on print, and opts out of LeaveGuard', () => {
    expect(bridgeSource).toContain('fixed bottom-3 left-3 z-[200] print-hidden');
    expect(bridgeSource).toContain('data-no-leave-guard=""');
    expect(bridgeSource).toContain('data-update-pill-clearance');
    expect(bridgeSource).toContain(
      '@media screen { aside[data-shell-chrome] { padding-bottom: 3.25rem !important; } }',
    );
    expect(bridgeSource).toContain('aria-expanded={expanded}');
    expect(bridgeSource).toContain('aria-haspopup="dialog"');
    expect(bridgeSource).toContain('role="dialog"');
  });

  it('uses opaque hover surfaces and only Ironbooks auto-inverting theme tokens', () => {
    expect(bridgeSource).not.toMatch(/\bdark:/);
    expect(bridgeSource).not.toMatch(/\bemerald-\d+\b/);
    expect(bridgeSource).not.toMatch(
      /\b(?:rose|indigo|blue|green|purple|sky|teal|orange|gray|zinc|neutral)-\d+\b/,
    );
    expect(bridgeSource).not.toContain('hover:bg-electric/');
    expect(bridgeSource).toContain('hover:bg-slate-50 hover:border-electric/60');
  });

  it('keeps all desktop IPC wiring intact', () => {
    for (const token of [
      'b.onMenu?.',
      'b.onNavigate?.',
      'quitAndInstall?.',
      'b.updates?.status?.',
      'b.updates?.onChange?.',
      'updates?.download?.',
      'b.spellcheck?.setEnabled?.',
      '<SetClosingDateHost />',
    ]) {
      expect(bridgeSource, token).toContain(token);
    }
  });
});
