// Child process for the migration-lock test: acts as a competing migrator. It records the
// bookkeeping table, then applies every migration inside a write transaction that it holds open
// for a while, so the parent opens the database while those migrations are not yet visible.
import Database from 'better-sqlite3';
import { readMigrationFiles } from 'drizzle-orm/migrator';

const [filePath, migrationsFolder, holdMs] = process.argv.slice(2);
const sqlite = new Database(filePath);
sqlite.pragma('journal_mode = WAL');
sqlite.exec(
  'CREATE TABLE IF NOT EXISTS "__drizzle_migrations" (id SERIAL PRIMARY KEY, hash text NOT NULL, created_at numeric)',
);
sqlite.exec('BEGIN IMMEDIATE');
const record = sqlite.prepare(
  'INSERT INTO "__drizzle_migrations" ("hash", "created_at") VALUES (?, ?)',
);
for (const migration of readMigrationFiles({ migrationsFolder })) {
  for (const statement of migration.sql) {
    if (statement.trim()) sqlite.exec(statement);
  }
  record.run(migration.hash, migration.folderMillis);
}
process.stdout.write('locked\n');
Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Number(holdMs));
sqlite.exec('COMMIT');
sqlite.close();
