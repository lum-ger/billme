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
