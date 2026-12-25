import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { gunzipSync } from 'node:zlib';
import { PRODUCT_PROFILE } from '../../../apps/pro-desktop/productProfile.js';
import { startPro, type ProHarness } from './harness.js';
import { repoRoot } from './server-fixtures.js';

/**
 * The upgrade of an installed Billme Pro 0.4.0: the user installs the new package, starts the app and must
 * find every document and booking again, without a command line.
 *
 * `fixtures/billme-pro-v0.4.0-data.sql.gz` is a dump of a database the code of tag v0.4.0 wrote itself
 * (bootstrap, migrations, first-start seeding from the shipped skr-kontenrahmen.sqlite, then documents, a bank
 * import, drafts, postings, a Storno, an asset with AfA through the 0.4.0 repositories). Only the generated
 * account keywords are cut to 40. So it holds what a hand-written fixture missed:
 * - ledger_accounts with the names of the 0.4.0 PDF extraction, which the DATEV catalogue replaced since, and
 *   accounts that catalogue no longer has (0040, booked here)
 * - bookings on SKR04: 0.4.0 had no setting for the chart and took the one with more accounts in the shipped file
 * - documents without a client (an empty id on a draft) and documents of a deleted client
 * - audit rows whose JSON contains a bare `undefined`, as 0.4.0 wrote for every invoice and offer
 */
const require = createRequire(join(repoRoot, 'packages', 'pglite-migration-cli', 'package.json'));
type SqliteDb = { exec(sql: string): void; close(): void };
const Database = require('better-sqlite3') as new (path: string) => SqliteDb;
const dump = gunzipSync(readFileSync(join(repoRoot, 'packages', 'integration-tests', 'fixtures', 'billme-pro-v0.4.0-data.sql.gz'))).toString('utf8');
const sha256File = (path: string) => createHash('sha256').update(readFileSync(path)).digest('hex');

const createV040Profile = async (roots: string[], extraSql = ''): Promise<{ root: string; source: string; target: string }> => {
  const root = await mkdtemp(join(tmpdir(), 'billme-it-pro-upgrade-'));
  roots.push(root);
  const source = join(root, PRODUCT_PROFILE.dbFileName);
  const db = new Database(source);
  db.exec(`BEGIN;${dump}${extraSql}COMMIT;`);
  db.close();
  return { root, source, target: join(root, PRODUCT_PROFILE.dataDirName) };
};

/**
 * 0.4.0 checked none of these fields; an empty due date is what its form for a new invoice starts with. Plus two
 * choices of the user: Ist-Versteuerung and one own tax account.
 */
const USER_DATA_SQL = `
  UPDATE invoices SET client='', due_date='' WHERE id='4';
  UPDATE offers SET valid_until='' WHERE id='offer-1';
  UPDATE invoice_payments SET date='', method='' WHERE invoice_id='invoice-numbered';
  UPDATE recurring_profiles SET end_date='', last_run='' WHERE id='rec1';
  UPDATE client_projects SET start_date='', end_date='' WHERE id=(SELECT MIN(id) FROM client_projects);
  UPDATE settings SET settings_json=json_set(settings_json,'$.legal.taxAccountingMethod','ist');
  UPDATE tax_case_account_mappings SET account_number='3805' WHERE chart='SKR04' AND tax_case_key='DE_STD_19' AND role='output_tax';
  INSERT INTO client_activities VALUES ('activity-empty','c1','note','','','');
  INSERT INTO client_emails VALUES ('email-empty','c1','','billing','',0,1,'2026-01-01','2026-01-01');
  INSERT INTO client_addresses VALUES ('address-empty','c1','','billing',NULL,NULL,'Musterstr. 1',NULL,'10115','Berlin','DE',0,0,'2026-01-01','2026-01-01');
`;

describe('starting Billme Pro on the data of 0.4.0', () => {
  const roots: string[] = [];
  let root: string;
  let source: string;
  let target: string;
  let sourceHash: string;
  let h: ProHarness;

  before(async () => {
    ({ root, source, target } = await createV040Profile(roots, USER_DATA_SQL));
    sourceHash = sha256File(source);
    h = await startPro(null, 'migration-pro', root);
  });
  after(async () => {
    await h?.close({ keepData: true });
    await Promise.all(roots.map((dir) => rm(dir, { recursive: true, force: true })));
  });

  test('the old file stays untouched and a backup of it is kept', async () => {
    assert.ok(existsSync(target));
    assert.equal(sha256File(source), sourceHash);
    assert.equal((await readdir(join(root, 'backups'))).length, 1);
    assert.deepEqual((await readdir(root)).filter((entry) => /staging|failed/.test(entry)), []);
  });

  test('documents, bank transactions, assets and settings are there', async () => {
    const invoices = await h.api.invoices.list();
    assert.deepEqual(invoices.map((invoice) => invoice.id).sort(), ['1', '2', '3', '4', 'invoice-former-client', 'invoice-from-offer', 'invoice-numbered']);
    const paid = invoices.find((invoice) => invoice.id === 'invoice-numbered')!;
    assert.equal(paid.status, 'paid');
    assert.equal(paid.payments.length, 1);
    assert.equal((await h.api.offers.list()).length, 2);
    // 0.4.0 deleted a client without touching its documents: they keep the name and address stored on them.
    const orphan = invoices.find((invoice) => invoice.id === 'invoice-former-client')!;
    assert.deepEqual([orphan.client, orphan.clientId ?? null], ['Ehemaliger Kunde GmbH', null]);
    assert.equal((await h.api.clients.list()).length, 3);
    assert.equal((await h.api.accounts.list()).length, 3);
    assert.equal((await h.api.transactions.list({})).length, 19);
    assert.equal((await h.api.pro.listAssets()).length, 1);
    assert.equal((await h.api.pro.listDatevExports({} as never)).length, 1);
  });

  test('fields 0.4.0 accepted empty block no list: dates follow from the document, texts get a placeholder', async () => {
    const draft = (await h.api.invoices.list()).find((invoice) => invoice.id === '4')!;
    assert.deepEqual([draft.client, draft.date, draft.dueDate], ['Unbekannt', '2023-10-26', '2023-11-09']);
    const offer = (await h.api.offers.list()).find((entry) => entry.id === 'offer-1')!;
    assert.ok(offer.dueDate > offer.date);
    const paid = (await h.api.invoices.list()).find((invoice) => invoice.id === 'invoice-numbered')!;
    assert.deepEqual([paid.payments[0]!.date, paid.payments[0]!.method], [paid.date, 'Unbekannt']);
    const profile = (await h.api.recurring.list()).find((entry) => entry.id === 'rec1')!;
    assert.deepEqual([profile.endDate ?? null, profile.lastRun ?? null], [null, null]);
    const client = (await h.api.clients.list()).find((entry) => entry.id === 'c1')!;
    assert.equal(client.emails!.some((email) => email.id === 'email-empty'), false);
    assert.ok(client.addresses!.some((address) => address.id === 'address-empty' && address.label));
  });

  test('settings with an IBAN and BIC 0.4.0 never checked open and stay saveable; a new wrong IBAN is refused', async () => {
    const settings = (await h.api.settings.get())!;
    assert.equal(settings.finance.iban, 'DE12 1005 0000 1234 5678 90');
    await h.api.settings.set({ settings: { ...settings, company: { ...settings.company, phone: '030 1' } } });
    assert.equal((await h.api.settings.get())!.company.phone, '030 1');
    await assert.rejects(() => h.api.settings.set({ settings: { ...settings, finance: { ...settings.finance, iban: 'DE00 0000' } } }), /IBAN/);
  });

  test('the books continue as double entry on the chart 0.4.0 booked on, and the setup asks for the legal form', async () => {
    const settings = (await h.api.settings.get())!;
    const profile = settings.businessReportingProfile!;
    assert.deepEqual([profile.profitDetermination, profile.chart, profile.legalForm], ['double_entry', 'SKR04', 'gmbh']);
    assert.equal(settings.onboardingDraftSaved, true);
    const accounts = await h.api.pro.listLedgerAccounts({ chart: 'SKR04', search: '6220' } as never);
    assert.match(accounts[0]?.name ?? '', /^Abschreibungen auf Sachanlagen/);
    await h.api.pro.getGuvReport({ from: '2025-01-01', to: '2025-12-31' } as never);
    await h.api.pro.getBilanzReport({ asOf: '2026-12-31' } as never);
  });

  test('only the tax account the user changed is taken over, not the 55 seeded ones 0.4.0 wrote for everybody', async () => {
    const mappings = await h.api.pro.listTaxCaseAccountMappings({} as never);
    assert.deepEqual(mappings.map((row) => [row.chart, row.taxCaseKey, row.role, row.accountNumber]), [['SKR04', 'DE_STD_19', 'output_tax', '3805']]);
  });

  test('Ist-Versteuerung stays Ist-Versteuerung', async () => {
    const policy = (await h.raw('GET', '/accounting/policy')).body;
    assert.deepEqual([policy.vatMethod, policy.activeChart], ['ist', 'SKR04']);
  });

  test('the journal is complete and balanced, including the Storno', async () => {
    const entries = await h.api.pro.listJournalEntries({} as never);
    assert.equal(entries.length, 6);
    for (const entry of entries) {
      const sum = entry.lines.reduce((total, line) => total + line.debitAmount - line.creditAmount, 0);
      assert.ok(Math.abs(sum) < 0.005, `entry ${entry.entryNumber} is not balanced`);
    }
    assert.equal(entries.filter((entry) => entry.status === 'reversed').length, 1);
  });

  test('an account the DATEV catalogue no longer has is kept as an own account when it was booked', async () => {
    const accounts = await h.api.pro.listLedgerAccounts({ chart: 'SKR04', search: '0040' } as never);
    const own = accounts.find((account) => account.accountNumber === '0040');
    assert.match(own?.name ?? '', /^Selbst geschaffene immaterielle Vermögensgegenstände/);
  });

  test('a standard account carries the corrected DATEV name, not the broken one of 0.4.0', async () => {
    const accounts = await h.api.pro.listLedgerAccounts({ chart: 'SKR03', search: '0210' } as never);
    assert.equal(accounts.find((account) => account.accountNumber === '0210')?.name, 'Maschinen');
  });

  test('the audit chain of 0.4.0 verifies, stays readable and can be continued', async () => {
    const before = await h.api.audit.verify();
    assert.deepEqual([before.ok, before.errors], [true, []]);
    assert.ok(before.count >= 24);
    const [client] = await h.api.clients.list();
    await h.api.clients.upsert({ client: { ...client!, notes: 'nach dem Update' } as never });
    const verified = await h.api.audit.verify();
    assert.deepEqual([verified.ok, verified.count > before.count], [true, true]);
  });
});

/** An open invoice over 119 € as 0.4.0 stored it, and a bank line over the same amount. */
const legacyInvoiceSql = (id: string, number: string) => `
  INSERT INTO invoices (id,client_id,client_number,number,client,client_email,client_address,date,due_date,service_period,tax_mode,tax_snapshot_json,amount,status,dunning_level,created_at,updated_at)
    VALUES ('${id}','c2','KD-0002','${number}','Kunde','kunde@kunde.example','Weg 1','2026-06-20','2026-07-04','2026-06','standard_vat',
      '{"vatRateApplied":19,"vatAmount":19,"netAmount":100,"grossAmount":119,"einvoiceCategoryCode":"S","label":"Regelbesteuerung","vatBreakdown":[{"rate":19,"netAmount":100,"vatAmount":19}]}',119,'open',0,'2026-06-20','2026-06-20');
  INSERT INTO invoice_items (invoice_id,position,description,tax_rate,quantity,price,total) VALUES ('${id}',0,'Beratung',19,1,100,100);`;
const legacyBankLineSql = (id: string) => `
  INSERT INTO transactions (id,account_id,date,amount,type,counterparty,purpose,status) VALUES ('${id}','acc1','2026-07-01',119,'income','Kunde','Zahlung','booked');
  INSERT INTO bank_transactions (id,tenant_id,account_id,date,amount,type,counterparty,purpose,status,source_transaction_id,created_at,updated_at)
    VALUES ('${id}','default','acc1','2026-07-01',119,'income','Kunde','Zahlung','booked','${id}','2026-07-01','2026-07-01');`;

/**
 * 0.4.0 wrote 1200 on every bank account, the bank of SKR03, while suggestions, tax and AfA came from SKR04, where
 * 1200 is "Forderungen aus Lieferungen und Leistungen".
 */
describe('taking over bookings 0.4.0 made on accounts of both charts', () => {
  const roots: string[] = [];
  const open: ProHarness[] = [];
  const start = async (label: string, extraSql = '') => {
    const { root } = await createV040Profile(roots, extraSql);
    const h = await startPro(null, label, root);
    open.push(h);
    return h;
  };
  const chooseChart = async (h: ProHarness, chart: 'SKR03' | 'SKR04') => {
    const settings = (await h.api.settings.get())!;
    await h.api.settings.set({ settings: {
      ...settings, onboardingCompleted: true, onboardingDraftSaved: false,
      businessReportingProfile: { ...settings.businessReportingProfile!, chart },
    } });
  };
  const bankLine = async (h: ProHarness, transactionId: string) => {
    const draft = (await h.api.pro.getDraftByTransactionId({ transactionId }))!;
    const line = draft.lines.find((entry) => entry.creditAmount > 0)!;
    return [line.accountNumber, draft.validationIssues.some((issue) => issue.code === 'BANK_LINE_MISMATCH')];
  };
  const openBankLine = 'imported-out';
  after(async () => {
    await Promise.all(open.map((h) => h.close({ keepData: true })));
    await Promise.all(roots.map((dir) => rm(dir, { recursive: true, force: true })));
  });

  test('a bank account books on the bank of the chart, never on Forderungen; an account the user chose stays', async () => {
    const h = await start('migration-pro-bank', "UPDATE accounts SET default_skr_account_number='1810' WHERE id='acc2';");
    const accounts = await h.api.accounts.list();
    assert.deepEqual(accounts.map((account) => [account.id, account.defaultSkrAccountNumber]).sort(), [['acc1', '1800'], ['acc2', '1810'], ['acc3', '1800']]);
    assert.deepEqual(await bankLine(h, openBankLine), ['1800', false]);
    // What is posted is posted: the journal keeps the numbers 0.4.0 wrote.
    const entries = await h.api.pro.listJournalEntries({} as never);
    assert.ok(entries.some((entry) => entry.lines.some((line) => line.accountNumber === '1200')));
  });

  test('the setup can still settle the chart although bookings came along, and only once', async () => {
    const h = await start('migration-pro-chart', "UPDATE accounts SET default_skr_account_number='1810' WHERE id='acc2';");
    await chooseChart(h, 'SKR03');
    assert.equal((await h.raw('GET', '/accounting/policy')).body.activeChart, 'SKR03');
    assert.deepEqual(await bankLine(h, openBankLine), ['1200', false]);
    // 1810 is no money account in SKR03.
    assert.ok((await h.api.accounts.list()).every((account) => account.defaultSkrAccountNumber === '1200'));
    // An account only SKR04 has keeps its name, so the booking stays readable.
    const accounts = await h.api.pro.listLedgerAccounts({ chart: 'SKR03', search: '3726' } as never);
    assert.match(accounts.find((account) => account.accountNumber === '3726')?.name ?? '', /Bauabzugsbetrag|Finanz/);
    await assert.rejects(() => chooseChart(h, 'SKR04'), /Kontenrahmen kann nach einer gebuchten/);
  });

  test('a bank line 0.4.0 called booked without a journal entry is open and can be booked; what is in the journal stays booked', async () => {
    const h = await start('migration-pro-open');
    const lines = await h.api.pro.listBankTransactions();
    assert.deepEqual(lines.filter((line) => line.status === 'booked').map((line) => line.id).sort(), ['reserved-account', 't13', 't14']);
    assert.ok(lines.every((line) => line.status === 'booked' || !line.linkedInvoiceId));
    // Its Storno opened this line again, on the bank of the chart.
    const reversed = (await h.api.pro.getDraftByTransactionId({ transactionId: 'imported-in' }))!;
    assert.deepEqual([reversed.workflowStatus, reversed.lines.map((line) => line.accountNumber)], ['reversed', ['1800', '9000']]);

    // 0.4.0 made this draft itself, as "posted". It is proposed afresh, on accounts of the chart and with its tax.
    const draft = (await h.api.pro.getDraftByTransactionId({ transactionId: 't9' }))!;
    assert.deepEqual([draft.workflowStatus, draft.lines.map((line) => line.accountNumber)], ['imported', ['1800', '4400']]);
    await h.api.pro.saveDraft({ draft: { ...draft, workflowStatus: 'suggested', lines: draft.lines.map((line) => (line.creditAmount > 0 ? { ...line, taxCaseKey: 'DE_STD_19' } : line)) } });
    for (const action of ['submit_for_review', 'approve'] as const) await h.api.pro.dispatchDraftAction({ transactionId: 't9', action });
    const { entry, issues } = await h.api.pro.postDraft({ draftId: draft.id });
    assert.deepEqual(issues.filter((issue) => issue.blocking), []);
    assert.deepEqual(entry.lines.map((line) => [line.accountNumber, line.debitAmount, line.creditAmount]), [['1800', 2200, 0], ['4400', 0, 1848.74], ['3806', 0, 351.26]]);
    assert.equal((await h.api.pro.listBankTransactions()).find((line) => line.id === 't9')!.status, 'booked');
    // A booking made in this version locks the chart as usual, even before the setup is finished.
    await assert.rejects(() => chooseChart(h, 'SKR03'), /Kontenrahmen kann nach einer gebuchten/);
  });

  test('a booking 0.4.0 put on Forderungen can be reversed and booked again on the bank', async () => {
    const h = await start('migration-pro-storno');
    const act = (action: 'create_correction' | 'submit_for_review' | 'approve') => h.api.pro.dispatchDraftAction({ transactionId: 't13', action });
    const wrong = (await h.api.pro.listJournalEntries({})).find((entry) => entry.sourceDraftId === 'draft-t13')!;
    assert.deepEqual(wrong.lines.map((line) => line.accountNumber), ['1375', '1200']);
    await h.api.pro.reverseJournalEntry({ entryId: wrong.id, reason: 'Bankseite auf Forderungen gebucht' });
    assert.equal((await h.api.pro.getDraftByTransactionId({ transactionId: 't13' }))!.workflowStatus, 'reversed');
    assert.equal((await h.api.pro.listBankTransactions()).find((line) => line.id === 't13')!.status, 'pending');
    const corrected = await act('create_correction');
    assert.deepEqual([corrected.lines.map((line) => line.accountNumber), corrected.validationIssues], [['1375', '1800'], []]);
    await h.api.pro.saveDraft({ draft: { ...corrected, workflowStatus: 'suggested' } });
    await act('submit_for_review');
    await act('approve');
    const { entry } = await h.api.pro.postDraft({ draftId: 'draft-t13' });
    assert.deepEqual(entry.lines.map((line) => line.accountNumber), ['1375', '1800']);
    // The Storno of 0.4.0 is known as one: it is no booking that could be reversed or checked.
    assert.equal((await h.api.pro.listJournalEntries({})).find((candidate) => candidate.entryNumber === 5)!.sourceType, 'reversal');
  });

  test('the setup proposes the chart the bookings fit', async () => {
    const h = await start('migration-pro-vote', "DROP TRIGGER journal_lines_no_update; UPDATE journal_lines SET account_number='4980' WHERE account_number IN ('3726','1375');");
    assert.equal((await h.api.settings.get())!.businessReportingProfile!.chart, 'SKR03');
    assert.equal((await h.raw('GET', '/accounting/policy')).body.activeChart, 'SKR03');
  });

  test('bank lines imported right before the update are in the accounting inbox; a rolled-back import is not', async () => {
    const h = await start('migration-pro-fresh-import', `
      INSERT INTO transactions (id,account_id,date,amount,type,counterparty,purpose,status) VALUES ('fresh','acc1','2026-07-03',-42.5,'expense','Bahn','Ticket','booked');
      UPDATE transactions SET deleted_at='2026-07-03T00:00:00Z' WHERE id IN ('t10','t14');`);
    const lines = await h.api.pro.listBankTransactions();
    assert.deepEqual(lines.filter((line) => line.id === 'fresh').map((line) => [line.date, line.amount, line.type, line.status, line.sourceTransactionId]), [['2026-07-03', -42.5, 'expense', 'pending', 'fresh']]);
    assert.equal((await h.api.pro.getDraftByTransactionId({ transactionId: 'fresh' }))!.lines.some((line) => line.accountNumber === '1800' && line.creditAmount === 42.5), true);
    // t14 is in the journal: its line stays, whatever happened to the import.
    assert.deepEqual(lines.map((line) => line.id).filter((id) => ['t10', 't14'].includes(id)), ['t14']);
  });

  test('an invoice 0.4.0 issued is not in the journal: its payments and corrections post nothing, the bank line books the income', async () => {
    const h = await start('migration-pro-invoices', `${['paid', 'linked', 'cancelled', 'credited'].map((id, index) => legacyInvoiceSql(`old-${id}`, `RE-2026-0${index + 1}0`)).join('')}${legacyBankLineSql('old-line')}`);
    const invoice = async (id: string) => (await h.api.invoices.list()).find((entry) => entry.id === id)!;
    const entries = async () => (await h.api.pro.listJournalEntries({})).length;
    const before = await entries();
    const date = '2026-07-01';

    const payment = { id: 'payment-old', date, amount: 119, method: 'Überweisung' };
    assert.equal((await h.raw('POST', '/invoices/old-paid/payments', { payment, reason: 'Zahlungseingang' })).status, 200);
    assert.equal((await invoice('old-paid')).status, 'paid');
    assert.equal((await h.raw('POST', '/invoices/old-paid/payments/payment-old/reverse', { expectedPayment: payment, reason: 'Falsche Rechnung' })).status, 200);
    assert.deepEqual([(await invoice('old-paid')).status, (await invoice('old-paid')).payments], ['open', []]);

    const line = async () => (await h.api.pro.listBankTransactions()).find((entry) => entry.id === 'old-line')!.status;
    await h.api.transactions.link({ transactionId: 'old-line', invoiceId: 'old-linked' });
    assert.deepEqual([(await invoice('old-linked')).status, await line()], ['paid', 'pending']);
    await h.api.transactions.unlink({ transactionId: 'old-line' });
    assert.deepEqual([(await invoice('old-linked')).status, (await invoice('old-linked')).payments, await line()], ['open', [], 'pending']);
    // 0.4.0 gave the payment of a linked line an id of its own; taken over, taking the link back finds it as well.
    await h.api.transactions.unlink({ transactionId: 'imported-in' });
    assert.deepEqual([(await invoice('invoice-numbered')).status, (await invoice('invoice-numbered')).payments], ['open', []]);

    // A Storno in the journal would take back income and VAT the journal never had.
    await h.api.documents.chainIssue({ operation: 'correction', id: 'old-storno', invoiceId: 'old-cancelled', kind: 'cancellation_invoice', date, dueDate: date, reason: 'Storno' });
    assert.equal((await invoice('old-cancelled')).status, 'cancelled');
    await h.api.documents.chainIssue({ operation: 'correction', id: 'old-credit', invoiceId: 'old-credited', kind: 'credit_note', amount: 19, date, dueDate: date, reason: 'Nachlass' });
    assert.equal(await entries(), before);
  });

  test('the bank list and the EÜR still know the invoice an open line pays', async () => {
    const h = await start('migration-pro-eur', `${legacyInvoiceSql('old-typed', 'RE-2026-010')} UPDATE invoices SET status='paid' WHERE id='old-typed'; INSERT INTO invoice_payments (id,invoice_id,date,amount,method) VALUES ('typed','old-typed','2026-07-02',119,'Bar');`);
    const settings = (await h.api.settings.get())!;
    await h.api.settings.set({ settings: { ...settings, onboardingCompleted: true, onboardingDraftSaved: false, businessReportingProfile: { jurisdiction: 'DE', legalForm: 'sole_proprietor', profitDetermination: 'eur', fiscalYearStart: '01-01', vatMethod: 'soll' } } });
    assert.equal((await h.api.transactions.list({})).find((line) => line.id === 'imported-in')?.linkedInvoiceId, 'invoice-numbered');
    const items = await h.api.eur.listItems({ taxYear: 2026 });
    assert.equal(items.find((item) => item.sourceId === 'imported-in')?.linkedViaInvoice, true);
    assert.equal(items.filter((item) => item.amountGross === 3450.5).length, 1);
    // A payment typed in on the invoice has no bank line; it is income all the same, net as the invoice says.
    assert.deepEqual(items.filter((item) => item.amountGross === 119 && item.flowType === 'income').map((item) => [item.date, item.amountNet, item.sourceType]), [['2026-07-02', 100, 'invoice']]);
  });
});

test('data that cannot be taken over keeps the app closed, names the reason and leaves the old file alone', async () => {
  const roots: string[] = [];
  try {
    const { root, source, target } = await createV040Profile(roots, "DROP TRIGGER audit_log_no_update; UPDATE audit_log SET reason='gefälscht' WHERE sequence=5;");
    const hash = sha256File(source);
    const error = await startPro(null, 'migration-pro-refused', root).then(() => null, (reason: Error & { code?: string }) => reason);
    assert.equal(error?.code, 'PRO_PGLITE_MIGRATION_FAILED');
    assert.match(error?.message ?? '', /0\.4\.0/);
    assert.match(error?.message ?? '', /audit log verification failed/i);
    assert.equal(existsSync(target), false, 'the app must not start empty next time');
    assert.equal(sha256File(source), hash);
  } finally {
    await Promise.all(roots.map((dir) => rm(dir, { recursive: true, force: true })));
  }
});
