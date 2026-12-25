import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { gunzipSync } from 'node:zlib';
import { expect, test } from '@playwright/test';
import { appUrl, launchDesktopApp } from '../support.mjs';

/** Start of the app itself: the update from 0.4.0, one instance per data folder, and a failed start the user can see. */
const require = createRequire(import.meta.url);
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const appDir = path.join(repoRoot, 'apps', 'pro-desktop');
const electronBinary = path.join(path.dirname(require.resolve('electron')), 'dist', 'electron');

/** Runs the built app without Playwright and waits for its exit. */
const runApp = (userDataDir, preloadArgs = []) => new Promise((resolve, reject) => {
  const child = spawn(electronBinary, [...preloadArgs, '.', '--no-sandbox'], {
    cwd: appDir,
    env: { ...process.env, BILLME_E2E_USER_DATA_DIR: userDataDir, VITE_DEV_SERVER_URL: '', ELECTRON_RENDERER_URL: '' },
    stdio: 'ignore',
  });
  const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('the app did not exit')); }, 25_000);
  child.once('exit', (code) => { clearTimeout(timer); resolve(code); });
});

test('the first start after the update from 0.4.0 shows the old data and asks for legal form and chart', async () => {
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'billme-upgrade-'));
  const dump = gunzipSync(fs.readFileSync(path.join(repoRoot, 'packages', 'integration-tests', 'fixtures', 'billme-pro-v0.4.0-data.sql.gz'))).toString('utf8');
  const old = new DatabaseSync(path.join(userDataDir, 'billme-pro-v2.sqlite'));
  old.exec(`BEGIN;${dump}COMMIT;`);
  old.close();

  const desktop = await launchDesktopApp({ app: 'pro', userDataDir });
  try {
    const { page, baseUrl } = desktop;
    await expect(page.getByRole('heading', { name: 'Billme Pro einrichten' })).toBeVisible({ timeout: 40_000 });
    // Opens on the questions 0.4.0 never asked, not on the last step because the rest is filled in.
    await expect(page.getByLabel('Rechtsform')).toHaveValue('gmbh');
    await expect(page.getByLabel('Kontenrahmen')).toHaveValue('SKR04');
    await page.getByRole('button', { name: 'Weiter zu Weitere Angaben' }).click();
    // The number range goes on; a preview of RE-…-001 would look like a reset.
    await expect(page.getByText(/Rechnung RE-\d{4}-106/)).toBeVisible();
    await page.getByLabel('IBAN').fill('DE02120300000000202051');
    await page.getByLabel('BIC').fill('BYLADEM1001');
    await page.getByRole('button', { name: 'Einrichtung abschließen' }).click();
    await expect(page.getByRole('heading', { name: 'Billme Pro einrichten' })).toHaveCount(0);
    await page.goto(appUrl(baseUrl, '/documents'));
    await expect(page.getByText('RE-2026-104').first()).toBeVisible();
    await page.screenshot({ path: test.info().outputPath('documents-after-upgrade.png') });
  } finally {
    await desktop.close();
  }
});

test('a second start on the same data closes itself and brings the first window back', async () => {
  const desktop = await launchDesktopApp({ app: 'pro' });
  try {
    await desktop.page.evaluate(() => window.billmeApi.settings.get()); // answers once the start is complete
    const windowState = () => desktop.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].isMinimized());
    await desktop.app.evaluate(({ BrowserWindow }) => {
      const win = BrowserWindow.getAllWindows()[0];
      globalThis.restored = 0;
      const restore = win.restore.bind(win);
      win.isMinimized = () => globalThis.restored === 0;
      win.restore = () => { globalThis.restored += 1; restore(); };
    });
    expect(await windowState()).toBe(true);
    expect(await runApp(desktop.userDataDir)).toBe(0);
    await expect.poll(windowState).toBe(false);
  } finally {
    await desktop.close();
  }
});

test('a start that fails says so in a dialog with the reason, the data folder and the log file', async () => {
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'billme-startup-'));
  try {
    // A 0.4.0 file that cannot be read; the app must neither start empty nor vanish without a word.
    fs.writeFileSync(path.join(userDataDir, 'billme-pro-v2.sqlite'), 'keine Datenbank'.repeat(500));
    const dialogFile = path.join(userDataDir, 'dialog.json');
    const preload = path.join(userDataDir, 'dialog-stub.cjs');
    fs.writeFileSync(preload, `const { dialog } = require('electron');
dialog.showErrorBox = (title, content) => require('node:fs').writeFileSync(${JSON.stringify(dialogFile)}, JSON.stringify({ title, content }));`);

    expect(await runApp(userDataDir, ['-r', preload])).toBe(1);
    const { title, content } = JSON.parse(fs.readFileSync(dialogFile, 'utf8'));
    expect(title).toBe('Billme Pro konnte nicht starten');
    expect(content).toContain('0.4.0');
    expect(content).toContain(userDataDir);
    const logFile = path.join(userDataDir, 'logs', fs.readdirSync(path.join(userDataDir, 'logs'))[0]);
    expect(content).toContain(logFile);
    expect(fs.readFileSync(logFile, 'utf8')).toContain('konnte nicht gestartet werden');
    expect(fs.existsSync(path.join(userDataDir, 'billme-pro-pglite'))).toBe(false);
  } finally {
    fs.rmSync(userDataDir, { recursive: true, force: true });
  }
});
