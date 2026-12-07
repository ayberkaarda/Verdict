export const findBound = (db, id) => db.query('SELECT id FROM items WHERE id = ?', [id]);
export const findTagged = (db, sql, id) => db.query(sql`SELECT id FROM items WHERE id = ${id}`);
