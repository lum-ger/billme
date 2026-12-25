import { existsSync } from 'node:fs';

/** Read-only access to the SQLite file of a desktop release up to v0.4.0, as far as the migration needs it. */
export interface SqliteSource {
  prepare(sql: string): { all(...values: unknown[]): unknown[]; get(...values: unknown[]): unknown };
  /** Consistent copy including changes that are still in the write-ahead log. */
  backup(destinationPath: string): Promise<unknown>;
  close(): void;
}

/**
 * Opens the file with the SQLite built into Node/Electron, so the desktop apps need no native module. Node before
 * 22.16 has none (or no backup) and uses the optional better-sqlite3 instead.
 */
export const openSqliteSource = async (path: string): Promise<SqliteSource> => {
  if (!existsSync(path)) throw new Error(`SQLite source does not exist: ${path}`);
  // Not a static import: bundlers and older Node versions do not know node:sqlite.
  const builtin = process.getBuiltinModule?.('node:sqlite') as typeof import('node:sqlite') | undefined;
  if (builtin?.backup) {
    const database = new builtin.DatabaseSync(path, { readOnly: true });
    return {
      prepare: (sql) => database.prepare(sql) as unknown as ReturnType<SqliteSource['prepare']>,
      backup: (destinationPath) => builtin.backup(database, destinationPath),
      close: () => database.close(),
    };
  }
  const { default: Database } = await import('better-sqlite3');
  return new Database(path, { readonly: true, fileMustExist: true }) as unknown as SqliteSource;
};
