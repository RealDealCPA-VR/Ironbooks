// Gap audit F44-09: the receipt drop zone said "Photos (JPG, PNG, HEIC) or PDF. It is read on this
// computer." while a HEIC photo is only stored (lib/services/receipts.ts HEIC_MESSAGE), and the
// phone page's "Choose photos or PDFs" picker asked for HEIC, so an iPhone sent its library photos
// in the one format that cannot be read. The hint now says HEIC photos are kept and typed in, and
// the phone picker no longer asks for HEIC.
import * as React from 'react';
import ReceiptDropZone from '@/components/ReceiptDropZone';
import MobileReceiptUploadPage from '@/app/m/receipt/[token]/page';
import { $, check, domTest, equal, mount, runDomTests, settle, stubFetch, textOf, until } from './kit';

function filesTransfer(files: File[]): DataTransfer {
  const dt = new DataTransfer();
  for (const f of files) dt.items.add(f);
  return dt;
}

async function drag(type: 'dragenter' | 'dragover' | 'drop', dt: DataTransfer) {
  window.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: dt }));
  await settle();
}

domTest('the drop hint does not promise to read HEIC photos', async () => {
  await mount(<ReceiptDropZone enabled />);
  const dt = filesTransfer([new File(['x'], 'IMG_0001.HEIC', { type: 'image/heic' })]);
  await drag('dragenter', dt);
  await drag('dragover', dt);
  const hint = await until(() => $('[data-drop-hint]'), 'the drop overlay');
  const text = textOf(hint);
  check(/JPG, PNG, WebP\) and PDFs are read on this computer/.test(text), `readable kinds are named (got "${text}")`);
  check(/HEIC photos are kept, and you type in their details/.test(text), `HEIC is said to be kept, not read (got "${text}")`);
  check(!/JPG, PNG, HEIC\) or PDF\. It is read/.test(text), 'the old promise is gone');
  await drag('dragenter', new DataTransfer());
  window.dispatchEvent(new DragEvent('dragleave', { bubbles: true, dataTransfer: dt }));
  window.dispatchEvent(new DragEvent('dragleave', { bubbles: true, dataTransfer: dt }));
  await settle();
});

domTest('a HEIC photo dropped is still added; a file of another kind is refused naming every kind', async () => {
  const calls = stubFetch({
    'POST /api/receipts': { receipt: { id: 'r1', filename: 'IMG_0001.HEIC', status: 'ready' } },
  });
  await mount(<ReceiptDropZone enabled />);
  await drag('drop', filesTransfer([new File(['x'], 'IMG_0001.HEIC', { type: 'image/heic' })]));
  await until(() => textOf().includes('Receipt added to your inbox'), 'the HEIC photo is added');
  equal(calls.filter((c) => c.method === 'POST').length, 1, 'one upload');
  await drag('drop', filesTransfer([new File(['x'], 'notes.txt', { type: 'text/plain' })]));
  await until(() => textOf().includes('notes.txt: Only photos (JPG, PNG, WebP, HEIC) and PDF files can be added as receipts.'), 'the refusal names every kind');
  equal(calls.filter((c) => c.method === 'POST').length, 1, 'nothing more was uploaded');
});

domTest('the phone page picker asks for the photo kinds that are read, not HEIC', async () => {
  window.__params = { token: 'tok123' };
  stubFetch({
    'GET /api/receipts/mobile/tok123': { companyName: 'Demo Co', expiresAt: new Date(Date.now() + 10 * 60000).toISOString(), remaining: 20, maxBytes: 25 * 1024 * 1024 },
  });
  await mount(<MobileReceiptUploadPage />);
  const picker = await until(() => $<HTMLInputElement>('input[aria-label="Choose receipt photos or PDF files"]'), 'the photo picker');
  const accept = picker.accept.split(',');
  check(!accept.some((t) => /heic|heif/i.test(t)), `the picker does not ask for HEIC (got "${picker.accept}")`);
  for (const t of ['image/jpeg', 'image/png', 'image/webp', 'application/pdf']) check(accept.includes(t), `the picker offers ${t}`);
  check(textOf().includes('Demo Co'), 'the page loaded');
});

runDomTests();
