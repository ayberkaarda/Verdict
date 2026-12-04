import { join } from 'node:path';
import { createDatabase } from '@verdict/core';

export const DATABASE_FILE_NAME = 'verdict.db';

/** Opens (and migrates) the database in `dataDir` and returns its user table names. */
export function checkDatabase(dataDir: string): { filePath: string; tables: string[] } {
  const filePath = join(dataDir, DATABASE_FILE_NAME);
  const service = createDatabase({ filePath });
  try {
    const rows = service.sqlite
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
      )
      .all() as { name: string }[];
    return { filePath, tables: rows.map((row) => row.name) };
  } finally {
    service.close();
  }
}
