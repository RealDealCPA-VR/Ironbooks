/**
 * Electron DOM regression tests for Wave 1 Web Connect, Bank Review, Import History,
 * ReceiptDropZone, and Return-to-Register dialog guards (WIP-1, WIP-7, WIP-8, WIP-9, WIP-13, S1-1).
 */
import { describe, it } from 'vitest';
import { expectAllPassed, runDomFile } from './domHarness';

describe('Wave 1 Web Connect, Bank Review, and Return-to-Register UI fixes', () => {
  it('enforces statement/account sync, modal return guards, guarded drops, query reload, card balance signs, and bulk row edits', async () => {
    expectAllPassed(await runDomFile('test/dom/webConnectWave1.dom.tsx'));
  }, 180_000);
});
