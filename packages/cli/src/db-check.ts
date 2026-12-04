import { join } from 'node:path';
import { createDatabase, type DatabaseService } from '@verdict/core';

export const DATABASE_FILE_NAME = 'verdict.db';

/** The database file inside a data directory; shared by `db check` and `engine --stdio`. */
export function databasePath(dataDir: string): string {
  return join(dataDir, DATABASE_FILE_NAME);
}

/** Opens (and migrates) the database in `dataDir`. */
export function openDataDirDatabase(dataDir: string): DatabaseService {
  return createDatabase({ filePath: databasePath(dataDir) });
}

/** Lists the user tables of an open database. */
export function listTables(service: DatabaseService): string[] {
  const rows = service.sqlite
    .prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
    )
    .all() as { name: string }[];
  return rows.map((row) => row.name);
}

/** Opens (and migrates) the database in `dataDir` and returns its user table names. */
export function checkDatabase(dataDir: string): { filePath: string; tables: string[] } {
  const service = openDataDirDatabase(dataDir);
  try {
    return { filePath: service.filePath, tables: listTables(service) };
  } finally {
    service.close();
  }
}
