/**
 * Write the sample "Start fresh" conversion files (test/fixtures/conversionSample.ts) to a folder,
 * as QuickBooks Desktop would export them, to try the Conversion Assistant by hand or from the
 * packaged-app check (scripts/e2e-conversion.mjs):
 *
 *   npx tsx scripts/write-conversion-sample.ts <folder>
 *
 * <folder>/            Lists.IIF, Trial Balance.csv, Open Invoices.csv, Unpaid Bills.csv
 * <folder>/unmatched/  the same, with a lists file that lacks the Savings account, so the
 *                      Trial Balance has a line the conversion must ask about.
 */
import fs from 'node:fs';
import path from 'node:path';
import { conversionSampleFiles, sampleListsIif } from '../test/fixtures/conversionSample';

const out = process.argv[2];
if (!out) {
  console.error('usage: npx tsx scripts/write-conversion-sample.ts <folder>');
  process.exit(1);
}
const unmatched = path.join(out, 'unmatched');
fs.mkdirSync(unmatched, { recursive: true });
for (const f of conversionSampleFiles()) {
  fs.writeFileSync(path.join(out, f.name), f.text);
  fs.writeFileSync(path.join(unmatched, f.name), f.name === 'Lists.IIF' ? sampleListsIif(['10200']) : f.text);
}
console.log(`wrote the sample conversion files to ${path.resolve(out)}`);
