/**
 * Regression suite for QBO / OFX / QFX / QIF Web Connect and Bank Feeds hardening (Wave 1).
 *
 * Covers:
 *  - Empty SGML/XML leaf tags (<CHECKNUM>\n, <FITID></FITID>, <MEMO/>) never create `{}` objects or collapse rows
 *  - XML/HTML entity decoding (&amp;, &apos;, &#39;, &#x26;) in payees & memos
 *  - Structured <PAYEE><NAME>…</NAME></PAYEE> + memo deduplication + payee population
 *  - OFX 2.x XML attributes (<OFX xmlns="...">), comments, multiline values
 *  - readBankAmount: (-12.50) stays negative, international currency symbols (€, £, C$), decimal comma option
 *  - parseOFXDate rejects non-existent calendar days (20260230), ofxAmount accepts thousands commas & trailing minus
 *  - Multi-account multi-currency <CURDEF> validation, <INVSTMTMSGSRSV1> & <SONRS><STATUS> error handling
 *  - QIF parsing (apostrophe dates, check numbers, bank & credit card types, flipSign)
 *  - End-to-end DB: <CHECKNUM> propagation into bank_transactions -> expenses.reference + check matching,
 *    <LEDGERBAL> persistence on bank_accounts & getReconcileInfo pre-fill, previewOFX, and undoFileImport
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import path from 'node:path';
import fs from 'node:fs';
import { eq, and } from 'drizzle-orm';
import { getDb, closeDb, type DB } from '@/lib/db';
import {
  users,
  companies,
  accounts,
  bankAccounts,
  bankTransactions,
  expenses,
} from '@/lib/db/schema';
import type { ServiceContext } from './_base';
import {
  parseOFX,
  parseOFXCurrency,
  parseQIF,
  parseCSV,
  readBankAmount,
  previewOFX,
  importTransactions,
  undoFileImport,
  listFileImports,
  detectNumericDateOrder,
} from './import';
import { categorize, suggestMatches } from './bankCategorize';
import { createExpense } from './expenses';
import { getReconcileInfo } from './reconcile';

const TEST_DIR = path.resolve(process.cwd(), '.bookkeeper-data', 'test-qbo-webconnect');
let db: DB;
let ctx: ServiceContext;
let checkingGlId: string;
let ccGlId: string;
let expenseGlId: string;
let checkingBankId: string;
let ccBankId: string;

beforeAll(async () => {
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
  db = await getDb(TEST_DIR);

  const [user] = await db
    .insert(users)
    .values({ email: 'qbo-test@ironbooks.local', name: 'QBO Tester', passwordHash: 'x' })
    .returning();
  const [company] = await db
    .insert(companies)
    .values({ name: 'Web Connect Co', ownerId: user.id })
    .returning();

  const [checkingGl] = await db
    .insert(accounts)
    .values({ companyId: company.id, code: '1000', name: 'Operating Checking', type: 'asset', subtype: 'checking' })
    .returning();
  const [ccGl] = await db
    .insert(accounts)
    .values({ companyId: company.id, code: '2100', name: 'Business Visa', type: 'liability', subtype: 'credit_card' })
    .returning();
  const [expGl] = await db
    .insert(accounts)
    .values({ companyId: company.id, code: '6100', name: 'Office Expense', type: 'expense', subtype: 'operating_expenses' })
    .returning();

  const [checkingBa] = await db
    .insert(bankAccounts)
    .values({ companyId: company.id, accountId: checkingGl.id, bankName: 'Chase Checking', accountNumber: '1111222233334444' })
    .returning();
  const [ccBa] = await db
    .insert(bankAccounts)
    .values({ companyId: company.id, accountId: ccGl.id, bankName: 'Chase Ink Visa', accountNumber: '5555666677778888' })
    .returning();

  checkingGlId = checkingGl.id;
  ccGlId = ccGl.id;
  expenseGlId = expGl.id;
  checkingBankId = checkingBa.id;
  ccBankId = ccBa.id;
  ctx = { db, companyId: company.id, userId: user.id };
}, 30_000);

afterAll(async () => {
  await closeDb();
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
});

describe('OFX / QBO / QFX parser hardening', () => {
  it('handles empty SGML/XML leaf tags without swallowing siblings or stringifying objects', () => {
    const qbo = `OFXHEADER:100
DATA:OFXSGML
<OFX>
<BANKMSGSRSV1>
<STMTTRNRS>
<STMTRS>
<CURDEF>USD
<BANKACCTFROM>
<BANKID>021000021
<ACCTID>1111222233334444
<ACCTTYPE>CHECKING
</BANKACCTFROM>
<BANKTRANLIST>
<STMTTRN>
<TRNTYPE>CHECK
<DTPOSTED>20260310120000[-5:EST]
<TRNAMT>-450.00
<FITID></FITID>
<CHECKNUM>
<NAME>AT&amp;T Mobility
<MEMO>AT&amp;T Mobility
</STMTTRN>
<STMTTRN>
<TRNTYPE>DEBIT
<DTPOSTED>20260312
<TRNAMT>1,250.50-
<FITID></FITID>
<CHECKNUM>1042
<PAYEE><NAME>O&apos;Reilly&#39;s Auto &amp; Parts</NAME></PAYEE>
<MEMO/>
</STMTTRN>
</BANKTRANLIST>
</STMTRS>
</STMTTRNRS>
</BANKMSGSRSV1>
</OFX>`;

    const rows = parseOFX(qbo);
    expect(rows).toHaveLength(2);
    expect(rows[0].fitId).toBeUndefined();
    expect(rows[0].payee).toBe('AT&T Mobility');
    // Identical memo is deduplicated
    expect(rows[0].description).toBe('AT&T Mobility');
    expect(rows[0].checkNumber).toBeUndefined();
    expect(rows[0].trnType).toBe('CHECK');

    expect(rows[1].fitId).toBeUndefined();
    expect(rows[1].amount).toBe('-1250.50');
    expect(rows[1].checkNumber).toBe('1042');
    expect(rows[1].payee).toBe("O'Reilly's Auto & Parts");
    expect(rows[1].description).toBe("O'Reilly's Auto & Parts");
  });

  it('parses OFX 2.x XML with xmlns attributes, comments, and multiline values', () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<!-- Bank Web Connect Export -->
<OFX xmlns="http://ofx.net/types/2003/04">
  <BANKMSGSRSV1>
    <STMTTRNRS>
      <STMTRS>
        <CURDEF>eur</CURDEF>
        <BANKTRANLIST>
          <STMTTRN>
            <TRNTYPE>DEBIT</TRNTYPE>
            <DTPOSTED>20260401</DTPOSTED>
            <TRNAMT>-88,25</TRNAMT>
            <FITID>XML-1</FITID>
            <NAME>CAFÉ
              FLORE</NAME>
            <MEMO>Client
              Lunch</MEMO>
          </STMTTRN>
        </BANKTRANLIST>
      </STMTRS>
    </STMTTRNRS>
  </BANKMSGSRSV1>
</OFX>`;

    expect(parseOFXCurrency(xml)).toBe('EUR');
    const rows = parseOFX(xml);
    expect(rows).toHaveLength(1);
    expect(rows[0].amount).toBe('-88.25');
    expect(rows[0].payee).toBe('CAFÉ FLORE');
    expect(rows[0].description).toBe('CAFÉ FLORE — Client Lunch');
  });

  it('rejects impossible OFX calendar dates like 20260230', () => {
    const bad = `<OFX><BANKMSGSRSV1><STMTTRNRS><STMTRS><BANKTRANLIST>
      <STMTTRN><TRNTYPE>DEBIT<DTPOSTED>20260230<TRNAMT>-10.00<FITID>BAD1<NAME>Test</STMTTRN>
    </BANKTRANLIST></STMTRS></STMTTRNRS></BANKMSGSRSV1></OFX>`;
    expect(() => parseOFX(bad)).toThrow(/is not a date/);
  });

  it('errors clearly on investment statements and OFX sign-on errors', () => {
    const inv = `<OFX><INVSTMTMSGSRSV1><INVSTMTTRNRS><INVSTMTRS></INVSTMTRS></INVSTMTTRNRS></INVSTMTMSGSRSV1></OFX>`;
    expect(() => parseOFX(inv)).toThrow(/investment/i);

    const err = `<OFX><SIGNONMSGSRSV1><SONRS><STATUS><CODE>15500<SEVERITY>ERROR<MESSAGE>Invalid credentials</STATUS></SONRS></SIGNONMSGSRSV1></OFX>`;
    expect(() => parseOFX(err)).toThrow(/Invalid credentials/);
  });

  it('reads per-statement currency in multi-account multi-currency files', () => {
    const multi = `<OFX>
      <BANKMSGSRSV1>
        <STMTTRNRS><STMTRS><CURDEF>USD<BANKACCTFROM><ACCTID>1111222233334444</BANKACCTFROM><BANKTRANLIST></BANKTRANLIST></STMTRS></STMTTRNRS>
        <STMTTRNRS><STMTRS><CURDEF>CAD<BANKACCTFROM><ACCTID>9999000011112222</BANKACCTFROM><BANKTRANLIST></BANKTRANLIST></STMTRS></STMTTRNRS>
      </BANKMSGSRSV1>
    </OFX>`;
    expect(parseOFXCurrency(multi, '4444')).toBe('USD');
    expect(parseOFXCurrency(multi, '2222')).toBe('CAD');
    expect(parseOFXCurrency(multi, null, 1)).toBe('CAD');
  });
});

describe('readBankAmount, CSV 2-digit dates, and QIF parser', () => {
  it('never double-negates (-12.50) and handles international currencies and European commas', () => {
    expect(readBankAmount('(-12.50)')).toBe('-12.50');
    expect(readBankAmount('$(12.50)')).toBe('-12.50');
    expect(readBankAmount('€1,234.56')).toBe('1234.56');
    expect(readBankAmount('-£45.00')).toBe('-45.00');
    expect(readBankAmount('C$99.95')).toBe('99.95');
    expect(readBankAmount('1.234,56', { decimalSeparator: ',' })).toBe('1234.56');
    expect(readBankAmount('-12,50', { decimalSeparator: ',' })).toBe('-12.50');
    expect(readBankAmount('12,50')).toBe('bad');
  });

  it('detects 2-digit year DD/MM/YY date order and parses European CSV with decimalSeparator', () => {
    expect(detectNumericDateOrder(['15/03/26', '20/03/26'])).toBe('DD/MM/YY');
    const csv = `Date,Description,Amount\n15/03/26,Paris Cafe,"-1.234,50"\n`;
    const rows = parseCSV(csv, {
      dateCol: 'Date',
      descriptionCol: 'Description',
      amountCol: 'Amount',
      decimalSeparator: ',',
    });
    expect(rows).toHaveLength(1);
    expect(rows[0].date.toISOString().slice(0, 10)).toBe('2026-03-15');
    expect(rows[0].amount).toBe('-1234.50');
  });

  it('parses QIF bank files with Quicken apostrophe dates and check numbers', () => {
    const qif = `!Type:Bank
D01/15'26
T-125.00
N1088
PApex Plumbing
MLeak repair
^
D01/20'26
T2,400.00
PClient Deposit
^`;
    const rows = parseQIF(qif);
    expect(rows).toHaveLength(2);
    expect(rows[0].date.toISOString().slice(0, 10)).toBe('2026-01-15');
    expect(rows[0].amount).toBe('-125.00');
    expect(rows[0].checkNumber).toBe('1088');
    expect(rows[0].payee).toBe('Apex Plumbing');
    expect(rows[1].amount).toBe('2400.00');
  });
});

describe('Web Connect preview, check propagation, ledger balance, and undo import', () => {
  const CHECKING_QBO = `OFXHEADER:100
DATA:OFXSGML
<OFX>
<SIGNONMSGSRSV1><SONRS><STATUS><CODE>0<SEVERITY>INFO</STATUS><FI><ORG>CHASE</FI></SONRS></SIGNONMSGSRSV1>
<BANKMSGSRSV1>
<STMTTRNRS>
<STMTRS>
<CURDEF>USD
<BANKACCTFROM>
<BANKID>021000021
<ACCTID>1111222233334444
<ACCTTYPE>CHECKING
</BANKACCTFROM>
<BANKTRANLIST>
<DTSTART>20260401
<DTEND>20260430
<STMTTRN>
<TRNTYPE>CHECK
<DTPOSTED>20260410
<TRNAMT>-325.00
<FITID>CHK-1099
<CHECKNUM>1099
<NAME>Acme Landlord
<MEMO>April rent
</STMTTRN>
<STMTTRN>
<TRNTYPE>CREDIT
<DTPOSTED>20260415
<TRNAMT>2500.00
<FITID>DEP-200
<NAME>Customer Retainer
</STMTTRN>
</BANKTRANLIST>
<LEDGERBAL>
<BALAMT>14250.75
<DTASOF>20260430
</LEDGERBAL>
<AVAILBAL>
<BALAMT>14000.00
<DTASOF>20260430
</AVAILBAL>
</STMTRS>
</STMTTRNRS>
</BANKMSGSRSV1>
</OFX>`;

  it('auto-matches account in previewOFX, imports check numbers + ledger balance, pre-fills Reconcile, and propagates Chk # on categorize', async () => {
    // 1. Preview without selecting a bank account auto-matches Chase Checking by ACCTID
    const preview = await previewOFX(ctx, { fileType: 'qbo', content: CHECKING_QBO });
    expect(preview.suggestedBankAccountId).toBe(checkingBankId);
    expect(preview.parsedCount).toBe(2);
    expect(preview.newCount).toBe(2);
    expect(preview.duplicateCount).toBe(0);
    expect(preview.statements[0].ledgerBalance).toBe('14250.75');
    expect(preview.statements[0].ledgerBalanceDate).toBe('2026-04-30');
    expect(preview.sampleRows[0].checkNumber).toBe('1099');

    // 2. Preview against CC account warns about bank-vs-credit-card & account number mismatch
    const wrongPreview = await previewOFX(ctx, {
      fileType: 'qbo',
      content: CHECKING_QBO,
      bankAccountId: ccBankId,
    });
    expect(wrongPreview.warnings.some((w) => /Account number mismatch/i.test(w))).toBe(true);
    expect(wrongPreview.warnings.some((w) => /liability\/credit card/i.test(w))).toBe(true);

    // 3. Import into Checking
    const summary = await importTransactions(ctx, {
      bankAccountId: checkingBankId,
      fileType: 'qbo',
      content: CHECKING_QBO,
      filename: 'chase-april.qbo',
      skipAutoPost: true,
    });
    expect(summary.imported).toBe(2);
    expect(summary.ledgerBalance).toBe('14250.75');
    expect(summary.ledgerBalanceDate).toBe('2026-04-30');

    // 4. Reconcile info exposes the downloaded bank balance for 1-click pre-fill
    const recInfo = await getReconcileInfo(ctx, checkingBankId);
    expect(recInfo.lastFeedBalance).toBe('14250.75');
    expect(recInfo.lastFeedBalanceDate?.toISOString().slice(0, 10)).toBe('2026-04-30');

    // 5. Staged transaction stores checkNumber, trnType, payee, and bankPayee
    const staged = await db
      .select()
      .from(bankTransactions)
      .where(and(eq(bankTransactions.companyId, ctx.companyId), eq(bankTransactions.fileImportId, summary.fileImportId)));
    const chkTxn = staged.find((t) => t.fitId === 'CHK-1099')!;
    expect(chkTxn.checkNumber).toBe('1099');
    expect(chkTxn.trnType).toBe('CHECK');
    expect(chkTxn.payee).toBe('Acme Landlord');

    // 6. Previewing the exact same file again marks both rows as duplicates
    const preview2 = await previewOFX(ctx, {
      fileType: 'qbo',
      content: CHECKING_QBO,
      bankAccountId: checkingBankId,
    });
    expect(preview2.duplicateCount).toBe(2);
    expect(preview2.newCount).toBe(0);

    // 7. Categorizing the check transaction creates an expense with method='check' and reference='1099'
    await categorize(ctx, {
      bankTransactionId: chkTxn.id,
      accountId: expenseGlId,
    });
    const [exp] = await db
      .select()
      .from(expenses)
      .where(and(eq(expenses.companyId, ctx.companyId), eq(expenses.reference, '1099')));
    expect(exp).toBeDefined();
    expect(exp.method).toBe('check');
    expect(exp.total).toBe('325.00');

    // 8. Attempting to undo an import with a matched transaction is refused with CONFLICT
    await expect(undoFileImport(ctx, summary.fileImportId)).rejects.toMatchObject({ code: 'CONFLICT' });

    // 9. History marks canUndo = false because 1 row is matched
    const hist = await listFileImports(ctx);
    const row = hist.find((h) => h.id === summary.fileImportId)!;
    expect(row.matchedCount).toBe(1);
    expect(row.unmatchedCount).toBe(1);
    expect(row.canUndo).toBe(false);
    expect(row.ledgerBalance).toBe('14250.75');
  });

  it('warns on inverted credit card polarity, supports flipSign, and allows undoFileImport when unmatched', async () => {
    const invertedCcQbo = `<OFX>
      <CREDITCARDMSGSRSV1><CCSTMTTRNRS><CCSTMTRS>
        <CURDEF>USD
        <CCACCTFROM><ACCTID>5555666677778888</CCACCTFROM>
        <BANKTRANLIST>
          <STMTTRN><TRNTYPE>DEBIT<DTPOSTED>20260401<TRNAMT>45.00<FITID>CC1<NAME>Coffee Shop</STMTTRN>
          <STMTTRN><TRNTYPE>DEBIT<DTPOSTED>20260402<TRNAMT>80.00<FITID>CC2<NAME>Office Depot</STMTTRN>
          <STMTTRN><TRNTYPE>DEBIT<DTPOSTED>20260403<TRNAMT>120.00<FITID>CC3<NAME>Cloud Host</STMTTRN>
        </BANKTRANLIST>
        <LEDGERBAL><BALAMT>-245.00<DTASOF>20260410</LEDGERBAL>
      </CCSTMTRS></CCSTMTTRNRS></CREDITCARDMSGSRSV1>
    </OFX>`;

    const preview = await previewOFX(ctx, {
      fileType: 'qbo',
      content: invertedCcQbo,
      bankAccountId: ccBankId,
    });
    expect(preview.suggestedFlipSign).toBe(true);
    expect(preview.warnings.some((w) => /Flip sign/i.test(w))).toBe(true);

    const imp = await importTransactions(ctx, {
      bankAccountId: ccBankId,
      fileType: 'qbo',
      content: invertedCcQbo,
      filename: 'visa-apr.qbo',
      flipSign: true,
      skipAutoPost: true,
    });
    expect(imp.imported).toBe(3);

    // Check that flipSign negated purchases to outflows (-45.00, etc.)
    const rows = await db
      .select()
      .from(bankTransactions)
      .where(eq(bankTransactions.fileImportId, imp.fileImportId));
    expect(rows.every((r) => Number(r.amount) < 0)).toBe(true);

    // Liability balance normalized to positive owed for Reconcile
    const ccRecInfo = await getReconcileInfo(ctx, ccBankId);
    expect(ccRecInfo.lastFeedBalance).toBe('245.00');

    // Undo import succeeds cleanly because none are matched yet
    const undone = await undoFileImport(ctx, imp.fileImportId);
    expect(undone.removedTransactions).toBe(3);

    const remaining = await db
      .select()
      .from(bankTransactions)
      .where(eq(bankTransactions.fileImportId, imp.fileImportId));
    expect(remaining).toHaveLength(0);

    // Confirm check-number match candidate scoring uses checkNumber directly against an unmatched check
    await createExpense(ctx, {
      date: new Date('2026-04-12T00:00:00Z'),
      method: 'check',
      reference: '1100',
      payeeName: 'Utility Co',
      paymentAccountId: checkingGlId,
      lines: [{ accountId: expenseGlId, amount: '175.00', description: 'Water' }],
    });
    const [stagedForMatch] = await db
      .insert(bankTransactions)
      .values({
        companyId: ctx.companyId,
        bankAccountId: checkingBankId,
        date: new Date('2026-04-12T00:00:00Z'),
        amount: '-175.00',
        description: 'Check Paid',
        payee: 'Utility Co',
        checkNumber: '1100',
        matched: false,
      })
      .returning();
    const candidates = await suggestMatches(ctx, stagedForMatch.id);
    expect(candidates.some((c) => c.referenceMatch && c.reference === '1100')).toBe(true);
  });
});
