import { existsSync } from 'node:fs';
import type { PgliteMigrationOptions, PgliteMigrationResult } from '@billme/server-data/pglite';

export interface LegacySqliteTakeoverOptions {
  /** Database file of a desktop release up to v0.4.0. */
  readonly sqlitePath: string;
  /** Data directory of this version. */
  readonly dataDir: string;
  readonly product: PgliteMigrationOptions['product'];
  readonly tenant: PgliteMigrationOptions['tenant'];
}

/**
 * First start after the update from v0.4.0 or older: takes the SQLite data over into the data directory of this
 * version. Does nothing when there is no old file or the data directory already exists. The old file is only read,
 * a copy of it goes to `backups/`, and the data directory appears only after a complete, verified import, so a
 * failed attempt never lets the app start empty.
 */
export const takeOverLegacySqlite = async (options: LegacySqliteTakeoverOptions): Promise<PgliteMigrationResult | null> => {
  if (existsSync(options.dataDir) || !existsSync(options.sqlitePath)) return null;
  const { migrateSqliteToPglite } = await import('@billme/server-data/pglite');
  try {
    return await migrateSqliteToPglite({
      sourcePath: options.sqlitePath,
      targetDataDir: options.dataDir,
      product: options.product,
      tenant: options.tenant,
    });
  } catch (cause) {
    throw new Error(
      `Die Daten von Billme 0.4.0 oder älter konnten nicht übernommen werden. Die App bleibt geschlossen, die alte Datei ${options.sqlitePath} ist unverändert. Grund: ${cause instanceof Error ? cause.message : String(cause)}`,
      { cause },
    );
  }
};
