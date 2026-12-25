import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { logger } from './logger.js';

test('the log goes to the folder the app sets, never to the folder it was started from', () => {
  const root = mkdtempSync(join(tmpdir(), 'billme-logger-'));
  const cwd = process.cwd();
  try {
    process.chdir(root);
    logger.warn('Test', 'vor dem Setzen des Ordners');
    assert.deepEqual(readdirSync(root), []);
    logger.setLogDir(join(root, 'Daten', 'logs'));
    logger.warn('Test', 'nach dem Setzen des Ordners');
    assert.ok(logger.filePath && existsSync(logger.filePath));
    assert.match(readFileSync(logger.filePath, 'utf8'), /nach dem Setzen/);
    assert.deepEqual(readdirSync(root), ['Daten']);
  } finally {
    process.chdir(cwd);
    rmSync(root, { recursive: true, force: true });
  }
});
