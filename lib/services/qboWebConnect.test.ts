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
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import path from 'node:path';
import fs from 'node:fs';
import { eq, and } from 'drizzle-orm';
import { getDb, closeDb, type DB } from '@/lib/db';
import {
  users,
  companies,
  accounts,
  aiAutoApplied,
  bankAccounts,
  bankTransactions,
  expenses,
  fileImports,
  journalEntries,
  otherNames,
  vendors,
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
import { createBankAccount, deleteBankAccount } from './bankAccounts';
import { categorize, suggestMatches, unmatch } from './bankCategorize';
import { bulkAccept } from './bankSuggest';
import { createExpense } from './expenses';
import { getReconcileInfo } from './reconcile';
import { nextCheckNumber } from './checkNumbers';
import { postJournalEntry } from './posting';
import { createBankRule } from './bankRules';
import { bulkAcceptSchema } from '@/lib/bankRules/schemas';
import { BALANCE_KEYS, hideBalances } from '@/lib/permissions/balances';
import { unionRoles, type RoleDefinition } from '@/lib/permissions/model';

let historyRouteCtx: ServiceContext;
vi.mock('@/lib/context', () => ({ getServerContext: vi.fn(async () => historyRouteCtx) }));
import { GET as importHistoryGET } from '@/app/api/import/history/route';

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

describe('Wave 1 review regressions (WIP-1..WIP-6, WIP-10..WIP-13, WIP-16, S1-1)', () => {
  it('WIP-1: pickStatement refuses account-number mismatch even when statementIndex is given (unless allowAccountMismatch)', async () => {
    const multiQbo = `<OFX>
      <BANKMSGSRSV1>
        <STMTTRNRS><STMTRS>
          <CURDEF>USD
          <BANKACCTFROM><ACCTID>1111222233334444<ACCTTYPE>CHECKING</BANKACCTFROM>
          <BANKTRANLIST>
            <STMTTRN><TRNTYPE>DEBIT<DTPOSTED>20260501<TRNAMT>-10.00<FITID>M1<NAME>Checking Coffee</STMTTRN>
          </BANKTRANLIST>
        </STMTRS></STMTTRNRS>
        <STMTTRNRS><STMTRS>
          <CURDEF>USD
          <BANKACCTFROM><ACCTID>5555666677778888<ACCTTYPE>SAVINGS</BANKACCTFROM>
          <BANKTRANLIST>
            <STMTTRN><TRNTYPE>CREDIT<DTPOSTED>20260502<TRNAMT>500.00<FITID>M2<NAME>Savings Interest</STMTTRN>
          </BANKTRANLIST>
        </STMTRS></STMTTRNRS>
      </BANKMSGSRSV1>
    </OFX>`;

    // Picking statement #1 (…8888) for Checking (…4444) is refused unless explicitly overridden.
    expect(() => parseOFX(multiQbo, '1111222233334444', { statementIndex: 1 })).toThrow(/for account …8888/i);
    await expect(
      importTransactions(ctx, {
        bankAccountId: checkingBankId,
        fileType: 'qbo',
        content: multiQbo,
        statementIndex: 1,
        skipAutoPost: true,
      }),
    ).rejects.toMatchObject({ code: 'VALIDATION' });

    // Matching statementIndex works, and explicit allowAccountMismatch override works when requested.
    expect(parseOFX(multiQbo, '1111222233334444', { statementIndex: 0 })).toHaveLength(1);
    expect(parseOFX(multiQbo, '1111222233334444', { statementIndex: 1, allowAccountMismatch: true })).toHaveLength(1);
  });

  it('WIP-2: raw "<" in leaf text does not drop later transactions, and STMTTRN count mismatch refuses cleanly', () => {
    const rawLtOfx = `OFXHEADER:100
<OFX><BANKMSGSRSV1><STMTTRNRS><STMTRS><BANKTRANLIST>
<STMTTRN>
<TRNTYPE>DEBIT
<DTPOSTED>20260501
<TRNAMT>-12.00
<FITID>LT1
<NAME>Vendor One
<MEMO>PAYMENT < 30 DAYS
</STMTTRN>
<STMTTRN>
<TRNTYPE>DEBIT
<DTPOSTED>20260502
<TRNAMT>-4.50
<FITID>LT2
<NAME>Small Purchase
<MEMO>COST <$5 TOTAL
</STMTTRN>
<STMTTRN>
<TRNTYPE>DEBIT
<DTPOSTED>20260503
<TRNAMT>-19.00
<FITID>LT3
<NAME>Alpha <Beta
<MEMO>IF X<Y THEN OK
</STMTTRN>
<STMTTRN>
<TRNTYPE>CREDIT
<DTPOSTED>20260504
<TRNAMT>100.00
<FITID>LT4
<NAME>Final Row Kept
</STMTTRN>
</BANKTRANLIST></STMTRS></STMTTRNRS></BANKMSGSRSV1></OFX>`;

    const rows = parseOFX(rawLtOfx);
    expect(rows).toHaveLength(4);
    expect(rows[0].description).toBe('Vendor One — PAYMENT < 30 DAYS');
    expect(rows[1].description).toBe('Small Purchase — COST <$5 TOTAL');
    expect(rows[2].payee).toBe('Alpha <Beta');
    expect(rows[2].description).toBe('Alpha <Beta — IF X<Y THEN OK');
    expect(rows[3].fitId).toBe('LT4');

    // A broken file with an unclosed bogus container trapping a <STMTTRN> refuses instead of silently dropping rows.
    const truncated = `<OFX><BANKMSGSRSV1><STMTTRNRS><STMTRS><BANKTRANLIST>
<STMTTRN><TRNTYPE>DEBIT<DTPOSTED>20260501<TRNAMT>-10.00<FITID>T1<NAME>First</STMTTRN>
<BROKEN>
<STMTTRN><TRNTYPE>DEBIT<DTPOSTED>20260502<TRNAMT>-20.00<FITID>T2<NAME>Second</STMTTRN>
</BANKTRANLIST></STMTRS></STMTTRNRS></BANKMSGSRSV1></OFX>`;
    expect(() => parseOFX(truncated)).toThrow(/found 2 <STMTTRN> transaction tags but could only read 1/i);
  });

  it('WIP-3: undoFileImport removes ai_auto_applied rows after unmatch instead of failing with FK 500', async () => {
    const qbo = `<OFX><BANKMSGSRSV1><STMTTRNRS><STMTRS>
      <BANKACCTFROM><ACCTID>1111222233334444<ACCTTYPE>CHECKING</BANKACCTFROM>
      <BANKTRANLIST>
        <STMTTRN><TRNTYPE>DEBIT<DTPOSTED>20260510<TRNAMT>-65.00<FITID>AI-UNDO-1<NAME>AI Auto Vendor</STMTTRN>
      </BANKTRANLIST>
    </STMTRS></STMTTRNRS></BANKMSGSRSV1></OFX>`;

    const imp = await importTransactions(ctx, {
      bankAccountId: checkingBankId,
      fileType: 'qbo',
      content: qbo,
      filename: 'ai-undo.qbo',
      skipAutoPost: true,
    });
    const [txn] = await db
      .select()
      .from(bankTransactions)
      .where(eq(bankTransactions.fileImportId, imp.fileImportId));
    const cat = await categorize(ctx, {
      bankTransactionId: txn.id,
      accountId: expenseGlId,
      source: 'ai',
    });
    await db.insert(aiAutoApplied).values({
      companyId: ctx.companyId,
      bankTransactionId: txn.id,
      journalEntryId: cat.entry.id,
      accountId: expenseGlId,
      confidence: '0.9700',
    });

    // Unmatch first (as required), then undoFileImport must succeed cleanly.
    await unmatch(ctx, txn.id);
    const undone = await undoFileImport(ctx, imp.fileImportId);
    expect(undone.removedTransactions).toBe(1);

    const remainingAi = await db
      .select()
      .from(aiAutoApplied)
      .where(eq(aiAutoApplied.bankTransactionId, txn.id));
    expect(remainingAi).toHaveLength(0);
  });

  it('WIP-4: deleteBankAccount clears file_imports.bank_account_id so an account with failed or 0-row imports can be unlinked', async () => {
    const [tempGl] = await db
      .insert(accounts)
      .values({ companyId: ctx.companyId, code: '1099', name: 'Temp Savings', type: 'asset', subtype: 'savings' })
      .returning();
    const tempBa = await createBankAccount(ctx, {
      accountId: tempGl.id,
      bankName: 'Temp Bank',
      accountNumber: '99887766',
    });

    // Trigger a failed import (0 lines staged, file_imports.bank_account_id populated).
    await expect(
      importTransactions(ctx, {
        bankAccountId: tempBa.id,
        fileType: 'ofx',
        content: 'NOT AN OFX FILE',
        filename: 'bad.ofx',
      }),
    ).rejects.toMatchObject({ code: 'VALIDATION' });

    // Also trigger a completed 0-row import.
    const emptyOfx = `<OFX><BANKMSGSRSV1><STMTTRNRS><STMTRS>
      <BANKACCTFROM><ACCTID>99887766<ACCTTYPE>SAVINGS</BANKACCTFROM>
      <BANKTRANLIST></BANKTRANLIST>
    </STMTRS></STMTTRNRS></BANKMSGSRSV1></OFX>`;
    const emptyImp = await importTransactions(ctx, {
      bankAccountId: tempBa.id,
      fileType: 'ofx',
      content: emptyOfx,
      filename: 'empty.ofx',
      skipAutoPost: true,
    });
    expect(emptyImp.imported).toBe(0);

    // Unlinking must succeed without FK violation and detach file_imports rows.
    const del = await deleteBankAccount(ctx, tempBa.id);
    expect(del.deleted).toBe(true);
    const [detached] = await db.select().from(fileImports).where(eq(fileImports.id, emptyImp.fileImportId));
    expect(detached.bankAccountId).toBeNull();
  });

  it('WIP-5: undoFileImport recomputes last_feed_balance/date from newest remaining import (or clears to null) and clears available balance', async () => {
    const [balGl] = await db
      .insert(accounts)
      .values({ companyId: ctx.companyId, code: '1098', name: 'Balance Rollback Checking', type: 'asset', subtype: 'checking' })
      .returning();
    const balBa = await createBankAccount(ctx, {
      accountId: balGl.id,
      bankName: 'Rollback Bank',
      accountNumber: '12340001',
    });

    const qbo1 = `<OFX><BANKMSGSRSV1><STMTTRNRS><STMTRS>
      <BANKACCTFROM><ACCTID>12340001<ACCTTYPE>CHECKING</BANKACCTFROM>
      <BANKTRANLIST><STMTTRN><TRNTYPE>CREDIT<DTPOSTED>20260330<TRNAMT>100.00<FITID>BAL1<NAME>Mar 30</STMTTRN></BANKTRANLIST>
      <LEDGERBAL><BALAMT>10000.00<DTASOF>20260330</LEDGERBAL>
      <AVAILBAL><BALAMT>9800.00<DTASOF>20260330</LEDGERBAL>
    </STMTRS></STMTTRNRS></BANKMSGSRSV1></OFX>`;
    const qbo2 = `<OFX><BANKMSGSRSV1><STMTTRNRS><STMTRS>
      <BANKACCTFROM><ACCTID>12340001<ACCTTYPE>CHECKING</BANKACCTFROM>
      <BANKTRANLIST><STMTTRN><TRNTYPE>CREDIT<DTPOSTED>20260331<TRNAMT>200.00<FITID>BAL2<NAME>Mar 31</STMTTRN></BANKTRANLIST>
      <LEDGERBAL><BALAMT>50000.00<DTASOF>20260331</LEDGERBAL>
      <AVAILBAL><BALAMT>49500.00<DTASOF>20260331</LEDGERBAL>
    </STMTRS></STMTTRNRS></BANKMSGSRSV1></OFX>`;

    const imp1 = await importTransactions(ctx, { bankAccountId: balBa.id, fileType: 'qbo', content: qbo1, skipAutoPost: true });
    const imp2 = await importTransactions(ctx, { bankAccountId: balBa.id, fileType: 'qbo', content: qbo2, skipAutoPost: true });

    let [baRow] = await db.select().from(bankAccounts).where(eq(bankAccounts.id, balBa.id));
    expect(baRow.lastFeedBalance).toBe('50000.00');
    expect(baRow.lastAvailableBalance).toBe('49500.00');

    // Undo imp2 -> restores imp1's ledger balance and clears available balance.
    await undoFileImport(ctx, imp2.fileImportId);
    [baRow] = await db.select().from(bankAccounts).where(eq(bankAccounts.id, balBa.id));
    expect(baRow.lastFeedBalance).toBe('10000.00');
    expect(baRow.lastFeedBalanceDate?.toISOString().slice(0, 10)).toBe('2026-03-30');
    expect(baRow.lastAvailableBalance).toBeNull();
    expect(baRow.lastAvailableBalanceDate).toBeNull();

    // Undo imp1 -> no remaining imports, clears lastFeedBalance/Date to null.
    await undoFileImport(ctx, imp1.fileImportId);
    [baRow] = await db.select().from(bankAccounts).where(eq(bankAccounts.id, balBa.id));
    expect(baRow.lastFeedBalance).toBeNull();
    expect(baRow.lastFeedBalanceDate).toBeNull();
    expect(baRow.lastAvailableBalance).toBeNull();
  });

  it('WIP-6: BALANCE_KEYS includes feed balances and GET /api/import/history enforces View Balance permission', async () => {
    for (const key of ['lastFeedBalance', 'lastAvailableBalance', 'ledgerBalance']) {
      expect(BALANCE_KEYS.has(key)).toBe(true);
    }
    const hidden = hideBalances({ lastFeedBalance: '100.00', lastAvailableBalance: '90.00', ledgerBalance: '100.00' });
    expect(hidden).toEqual({
      lastFeedBalance: null,
      lastAvailableBalance: null,
      ledgerBalance: null,
      balanceHidden: true,
    });

    const roleNoBalance: RoleDefinition = {
      key: 'clerk_no_balance',
      name: 'Clerk No Balance',
      description: '',
      builtin: false,
      permissions: { 'banking.bank_accounts': ['view'], 'banking.bank_feeds': ['view'] },
      flags: {},
    };
    const roleWithBalance: RoleDefinition = {
      key: 'clerk_with_balance',
      name: 'Clerk With Balance',
      description: '',
      builtin: false,
      permissions: { 'banking.bank_accounts': ['view', 'view_balance'], 'banking.bank_feeds': ['view'] },
      flags: {},
    };

    const req = () => {
      const u = new URL('http://localhost/api/import/history');
      return Object.assign(new Request(u), { nextUrl: u }) as never;
    };

    historyRouteCtx = { ...ctx, access: unionRoles([roleNoBalance]) };
    const deniedRes = await importHistoryGET(req());
    expect(deniedRes.status).toBe(200);
    const deniedBody = (await deniedRes.json()) as { imports: Array<{ ledgerBalance: string | null; balanceHidden?: boolean }> };
    expect(deniedBody.imports.length).toBeGreaterThan(0);
    expect(deniedBody.imports.every((r) => r.ledgerBalance === null && r.balanceHidden === true)).toBe(true);

    historyRouteCtx = { ...ctx, access: unionRoles([roleWithBalance]) };
    const allowedRes = await importHistoryGET(req());
    const allowedBody = (await allowedRes.json()) as { imports: Array<{ ledgerBalance: string | null; balanceHidden?: boolean }> };
    expect(allowedBody.imports.some((r) => r.ledgerBalance === '14250.75')).toBe(true);
    expect(allowedBody.imports.every((r) => !r.balanceHidden)).toBe(true);
  });

  it('WIP-10: parseQIF refuses multi-account exports cleanly while allowing single-account files with !Account metadata', () => {
    const multiAccountQif = `!Account
NChecking
TBank
^
!Type:Bank
D01/15'26
T-100.00
PVendor A
^
!Account
NBusiness Visa
TCCard
^
!Type:CCard
D01/16'26
T-50.00
PVendor B
^`;
    expect(() => parseQIF(multiAccountQif)).toThrow(/multiple accounts.*Checking.*Business Visa/i);

    const twoTypeSectionsQif = `!Type:Bank
D01/15'26
T-20.00
PA
^
!Type:CCard
D01/16'26
T-30.00
PB
^`;
    expect(() => parseQIF(twoTypeSectionsQif)).toThrow(/multiple accounts/i);

    const singleWithHeaders = `!Option:AutoSwitch
!Account
NChecking
TBank
^
!Clear:AutoSwitch
!Type:Cat
NOffice Supplies
^
!Account
NChecking
TBank
^
!Type:Bank
D02/10'26
T-45.00
PStaples
^`;
    const rows = parseQIF(singleWithHeaders);
    expect(rows).toHaveLength(1);
    expect(rows[0].payee).toBe('Staples');
    expect(rows[0].amount).toBe('-45.00');
  });

  it('WIP-11 & WIP-16: numeric trace IDs on POS/DEBIT never become checks or advance nextCheckNumber, and reference persists on deposits/transfers/JEs', async () => {
    const [chkGl] = await db
      .insert(accounts)
      .values({ companyId: ctx.companyId, code: '1097', name: 'Check Guard Checking', type: 'asset', subtype: 'checking' })
      .returning();
    const [savGl] = await db
      .insert(accounts)
      .values({ companyId: ctx.companyId, code: '1096', name: 'Transfer Savings', type: 'asset', subtype: 'savings' })
      .returning();
    const [revGl] = await db
      .insert(accounts)
      .values({ companyId: ctx.companyId, code: '4099', name: 'Service Revenue', type: 'revenue', subtype: 'sales' })
      .returning();
    const [loanGl] = await db
      .insert(accounts)
      .values({ companyId: ctx.companyId, code: '2599', name: 'Equipment Loan', type: 'liability', subtype: 'long_term_liability' })
      .returning();
    const chkBa = await createBankAccount(ctx, { accountId: chkGl.id, bankName: 'Guard Bank', accountNumber: '77770001' });
    const loanBa = await createBankAccount(ctx, { accountId: loanGl.id, bankName: 'Loan Feed', accountNumber: '77770002' });

    // Seed check #1051 so next check number starts at 1052.
    await createExpense(ctx, {
      date: new Date('2026-05-01T00:00:00Z'),
      method: 'check',
      reference: '1051',
      payeeName: 'Landlord',
      paymentAccountId: chkGl.id,
      lines: [{ accountId: expenseGlId, amount: '500.00' }],
    });
    expect(await nextCheckNumber(ctx, chkGl.id)).toBe('1052');

    // 1. POS debit with all-digit CHECKNUM (trace ID 20260312) must be method='cash', NOT 'check'.
    const [posTxn] = await db
      .insert(bankTransactions)
      .values({
        companyId: ctx.companyId,
        bankAccountId: chkBa.id,
        date: new Date('2026-05-02T00:00:00Z'),
        amount: '-18.50',
        description: 'POS PURCHASE',
        payee: 'Corner Cafe',
        checkNumber: '20260312',
        trnType: 'POS',
        matched: false,
      })
      .returning();
    const posRes = await categorize(ctx, { bankTransactionId: posTxn.id, accountId: expenseGlId });
    const [posExp] = await db.select().from(expenses).where(eq(expenses.id, posRes.document.id));
    expect(posExp.method).toBe('cash');
    expect(posExp.reference).toBe('20260312');
    // Next check number stays 1052 (NOT 20260313)!
    expect(await nextCheckNumber(ctx, chkGl.id)).toBe('1052');

    // 2. CSV/QIF outflow (no trnType) WITHOUT checkNumber where user types a numeric confirmation ref -> method='cash'.
    const [csvNoChk] = await db
      .insert(bankTransactions)
      .values({
        companyId: ctx.companyId,
        bankAccountId: chkBa.id,
        date: new Date('2026-05-03T00:00:00Z'),
        amount: '-22.00',
        description: 'Online Bill Pay',
        payee: 'Utility',
        matched: false,
      })
      .returning();
    const csvNoChkRes = await categorize(ctx, {
      bankTransactionId: csvNoChk.id,
      accountId: expenseGlId,
      reference: '99887766',
    });
    const [csvNoChkExp] = await db.select().from(expenses).where(eq(expenses.id, csvNoChkRes.document.id));
    expect(csvNoChkExp.method).toBe('cash');
    expect(csvNoChkExp.reference).toBe('99887766');
    expect(await nextCheckNumber(ctx, chkGl.id)).toBe('1052');

    // 3. CSV/QIF outflow (no trnType) WITH checkNumber from check column -> method='check'.
    const [csvChk] = await db
      .insert(bankTransactions)
      .values({
        companyId: ctx.companyId,
        bankAccountId: chkBa.id,
        date: new Date('2026-05-04T00:00:00Z'),
        amount: '-75.00',
        description: 'Check #1052 — Plumber',
        payee: 'Plumber',
        checkNumber: '1052',
        matched: false,
      })
      .returning();
    const csvChkRes = await categorize(ctx, { bankTransactionId: csvChk.id, accountId: expenseGlId });
    const [csvChkExp] = await db.select().from(expenses).where(eq(expenses.id, csvChkRes.document.id));
    expect(csvChkExp.method).toBe('check');
    expect(csvChkExp.reference).toBe('1052');
    expect(await nextCheckNumber(ctx, chkGl.id)).toBe('1053');

    // 4. Deposit (money IN) persists typed reference on its posted journal entry.
    const [depTxn] = await db
      .insert(bankTransactions)
      .values({
        companyId: ctx.companyId,
        bankAccountId: chkBa.id,
        date: new Date('2026-05-05T00:00:00Z'),
        amount: '350.00',
        description: 'Customer Check Deposit',
        checkNumber: '4470',
        matched: false,
      })
      .returning();
    const depRes = await categorize(ctx, {
      bankTransactionId: depTxn.id,
      accountId: revGl.id,
      reference: '4471',
    });
    expect(depRes.document.kind).toBe('deposit');
    const [depJe] = await db.select().from(journalEntries).where(eq(journalEntries.id, depRes.entry.id));
    expect(depJe.reference).toBe('4471');

    // 5. Transfer persists typed reference on its posted journal entry.
    const [xferTxn] = await db
      .insert(bankTransactions)
      .values({
        companyId: ctx.companyId,
        bankAccountId: chkBa.id,
        date: new Date('2026-05-06T00:00:00Z'),
        amount: '-200.00',
        description: 'Transfer to Savings',
        matched: false,
      })
      .returning();
    const xferRes = await categorize(ctx, {
      bankTransactionId: xferTxn.id,
      accountId: savGl.id,
      reference: 'XFER-99',
    });
    expect(xferRes.document.kind).toBe('transfer');
    const [xferJe] = await db.select().from(journalEntries).where(eq(journalEntries.id, xferRes.entry.id));
    expect(xferJe.reference).toBe('XFER-99');

    // 6. Journal entry fallback (loan account) persists typed reference on its posted journal entry.
    const [jeTxn] = await db
      .insert(bankTransactions)
      .values({
        companyId: ctx.companyId,
        bankAccountId: loanBa.id,
        date: new Date('2026-05-07T00:00:00Z'),
        amount: '-150.00',
        description: 'Loan Fee',
        matched: false,
      })
      .returning();
    const jeRes = await categorize(ctx, {
      bankTransactionId: jeTxn.id,
      accountId: expenseGlId,
      reference: 'LN-77',
    });
    expect(jeRes.document.kind).toBe('journal');
    const [fallbackJe] = await db.select().from(journalEntries).where(eq(journalEntries.id, jeRes.entry.id));
    expect(fallbackJe.reference).toBe('LN-77');
  });

  it('WIP-12: re-importing pre-v1.9.1 FITID-less and entity-encoded OFX files dedupes cleanly', async () => {
    const [legGl] = await db
      .insert(accounts)
      .values({ companyId: ctx.companyId, code: '1095', name: 'Legacy Dedupe Checking', type: 'asset', subtype: 'checking' })
      .returning();
    const legBa = await createBankAccount(ctx, { accountId: legGl.id, bankName: 'Legacy Bank', accountNumber: '33330001' });

    const ofx = `<OFX><BANKMSGSRSV1><STMTTRNRS><STMTRS>
      <BANKACCTFROM><ACCTID>33330001<ACCTTYPE>CHECKING</BANKACCTFROM>
      <BANKTRANLIST>
        <STMTTRN>
          <TRNTYPE>DEBIT
          <DTPOSTED>20260515
          <TRNAMT>-49.99
          <NAME>AT&amp;T Mobility
          <MEMO>AT&amp;T Mobility
        </STMTTRN>
        <STMTTRN>
          <TRNTYPE>DEBIT
          <DTPOSTED>20260516
          <TRNAMT>-15.00
          <FITID>TXN&amp;99
          <NAME>Coffee
        </STMTTRN>
      </BANKTRANLIST>
    </STMTRS></STMTTRNRS></BANKMSGSRSV1></OFX>`;

    const parsed = parseOFX(ofx);
    expect(parsed[0].description).toBe('AT&T Mobility');
    expect(parsed[0].legacyDescription).toBe('AT&amp;T Mobility — AT&amp;T Mobility');
    expect(parsed[1].fitId).toBe('TXN&99');
    expect(parsed[1].legacyFitId).toBe('TXN&amp;99');

    // Simulate pre-v1.9.1 staged rows (old csv-hash key from undecoded+undeduplicated description, and undecoded FITID).
    const crypto = await import('node:crypto');
    const oldRaw = `${new Date('2026-05-15T00:00:00.000Z').toISOString()}|AT&amp;T Mobility — AT&amp;T Mobility|-49.99|0`;
    const oldHash = 'csv-hash:' + crypto.createHash('sha256').update(oldRaw).digest('hex').slice(0, 32);
    await db.insert(bankTransactions).values([
      {
        companyId: ctx.companyId,
        bankAccountId: legBa.id,
        fitId: oldHash,
        date: new Date('2026-05-15T00:00:00.000Z'),
        description: 'AT&amp;T Mobility — AT&amp;T Mobility',
        amount: '-49.99',
        matched: false,
      },
      {
        companyId: ctx.companyId,
        bankAccountId: legBa.id,
        fitId: 'TXN&amp;99',
        date: new Date('2026-05-16T00:00:00.000Z'),
        description: 'Coffee',
        amount: '-15.00',
        matched: false,
      },
    ]);

    const prev = await previewOFX(ctx, { fileType: 'ofx', content: ofx, bankAccountId: legBa.id });
    expect(prev.duplicateCount).toBe(2);
    expect(prev.newCount).toBe(0);

    const imp = await importTransactions(ctx, {
      bankAccountId: legBa.id,
      fileType: 'ofx',
      content: ofx,
      skipAutoPost: true,
    });
    expect(imp.imported).toBe(0);
    expect(imp.skippedDupes).toBe(2);
  });

  it('WIP-13: getReconcileInfo negates overpaid positive liability balances as negative owed and listFileImports includes account type/currency', async () => {
    const overpaidCcQbo = `<OFX><CREDITCARDMSGSRSV1><CCSTMTTRNRS><CCSTMTRS>
      <CURDEF>USD
      <CCACCTFROM><ACCTID>5555666677778888</CCACCTFROM>
      <BANKTRANLIST></BANKTRANLIST>
      <LEDGERBAL><BALAMT>50.00<DTASOF>20260520</LEDGERBAL>
    </CCSTMTRS></CCSTMTTRNRS></CREDITCARDMSGSRSV1></OFX>`;

    const imp = await importTransactions(ctx, {
      bankAccountId: ccBankId,
      fileType: 'qbo',
      content: overpaidCcQbo,
      filename: 'visa-overpaid.qbo',
      skipAutoPost: true,
    });

    const info = await getReconcileInfo(ctx, ccBankId);
    expect(info.lastFeedBalance).toBe('-50.00');

    // listFileImports includes bankAccount metadata (glAccountType, glAccountSubtype, currency) even on a 0-row import.
    const hist = await listFileImports(ctx);
    const row = hist.find((h) => h.id === imp.fileImportId)!;
    expect(row.bankAccount?.id).toBe(ccBankId);
    expect(row.bankAccount?.glAccountType).toBe('liability');
    expect(row.bankAccount?.glAccountSubtype).toBe('credit_card');

    // Zero balance stays '0.00' (not '-0.00').
    await db.update(bankAccounts).set({ lastFeedBalance: '0.00' }).where(eq(bankAccounts.id, ccBankId));
    const zeroInfo = await getReconcileInfo(ctx, ccBankId);
    expect(zeroInfo.lastFeedBalance).toBe('0.00');
  });

  it('S1-1: bulkAcceptSchema describes every field and bulkAccept preserves vendorId, otherNameId, memo, and reference', async () => {
    // Verify schema accepts new fields and every field in bulkItemSchema carries a .describe() text.
    const [vendor] = await db
      .insert(vendors)
      .values({ companyId: ctx.companyId, displayName: 'Acme Contracting' })
      .returning();
    const [other] = await db
      .insert(otherNames)
      .values({ companyId: ctx.companyId, name: 'City Licensing' })
      .returning();

    const parsedExplicit = bulkAcceptSchema.parse({
      items: [
        {
          bankTransactionId: '11111111-1111-4111-8111-111111111111',
          accountId: expenseGlId,
          vendorId: vendor.id,
          memo: 'Job 42',
          reference: 'REF-42',
        },
        {
          bankTransactionId: '22222222-2222-4222-8222-222222222222',
          otherNameId: other.id,
          memo: 'Permit fee',
          reference: 'PERMIT-7',
        },
      ],
    });
    expect('items' in parsedExplicit && parsedExplicit.items[0].vendorId).toBe(vendor.id);
    expect('items' in parsedExplicit && parsedExplicit.items[0].reference).toBe('REF-42');
    expect('items' in parsedExplicit && parsedExplicit.items[1].otherNameId).toBe(other.id);

    // Every field of bulkItemSchema must have a non-empty description (required by agent schema guardrails).
    const itemsOption = bulkAcceptSchema.options[1];
    const itemShape = itemsOption.shape.items.element.shape;
    for (const [field, schema] of Object.entries(itemShape)) {
      expect(schema.description, `bulkItemSchema.${field} must have .describe()`).toBeTruthy();
    }

    // Create a rule so the second transaction gets a high-confidence suggestion (no explicit accountId).
    await createBankRule(ctx, {
      name: 'City Permit Rule',
      matchField: 'description',
      matchOperator: 'contains',
      matchValue: 'CITY PERMIT',
      setAccountId: expenseGlId,
      mode: 'suggest',
    });

    const [t1, t2] = await db
      .insert(bankTransactions)
      .values([
        {
          companyId: ctx.companyId,
          bankAccountId: checkingBankId,
          date: new Date('2026-06-01T00:00:00Z'),
          amount: '-410.00',
          description: 'ACME CONTRACTING LLC',
          matched: false,
        },
        {
          companyId: ctx.companyId,
          bankAccountId: checkingBankId,
          date: new Date('2026-06-02T00:00:00Z'),
          amount: '-85.00',
          description: 'CITY PERMIT DESK',
          matched: false,
        },
      ])
      .returning();

    const res = await bulkAccept(
      ctx,
      {
        items: [
          {
            bankTransactionId: t1.id,
            accountId: expenseGlId,
            vendorId: vendor.id,
            memo: 'Job 42',
            reference: 'REF-42',
          },
          {
            // No explicit accountId — simulates "Accept all high-confidence" carrying row edits.
            bankTransactionId: t2.id,
            otherNameId: other.id,
            memo: 'Annual permit',
            reference: 'PERMIT-7',
          },
        ],
      },
      { localModel: false },
    );

    expect(res.failed).toEqual([]);
    expect(res.accepted).toHaveLength(2);

    const [exp1] = await db.select().from(expenses).where(eq(expenses.postedEntryId, res.accepted[0].entryId));
    expect(exp1.vendorId).toBe(vendor.id);
    expect(exp1.memo).toBe('Job 42');
    expect(exp1.reference).toBe('REF-42');

    const [exp2] = await db.select().from(expenses).where(eq(expenses.postedEntryId, res.accepted[1].entryId));
    expect(exp2.otherNameId).toBe(other.id);
    expect(exp2.memo).toBe('Annual permit');
    expect(exp2.reference).toBe('PERMIT-7');
    void postJournalEntry;
  });
});
