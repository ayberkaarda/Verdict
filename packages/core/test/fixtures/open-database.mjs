// Child process for the concurrent-migration test: waits for a shared start time, then opens
// (and migrates) the database and reports how many migrations are recorded.
const [coreUrl, filePath, startAt] = process.argv.slice(2);
const { createDatabase } = await import(coreUrl);
while (Date.now() < Number(startAt)) {
  // Spin so every child starts opening at the same moment.
}
const database = createDatabase({ filePath, busyTimeoutMs: 20000 });
const { n } = database.sqlite.prepare('select count(*) as n from "__drizzle_migrations"').get();
database.close();
process.stdout.write(JSON.stringify({ n }));
