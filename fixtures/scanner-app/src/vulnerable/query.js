export function findItem(db, name) {
  return db.query('SELECT name FROM items WHERE name = ' + name);
}
