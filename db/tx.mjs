/**
 * Transaction helper and failure injection.
 *
 * SQLite will not start a transaction inside one, so callers nest through SAVEPOINTs instead. That
 * lets a route wrap a whole multi-step mutation while a module underneath still asks for its own
 * unit of work without either having to know about the other.
 */

const depth = new WeakMap();

export function withTx(db, fn) {
  const d = depth.get(db) ?? 0;

  if (d > 0) {
    const sp = `vh_sp_${d}`;
    db.exec(`savepoint ${sp}`);
    depth.set(db, d + 1);
    try {
      const out = fn();
      db.exec(`release ${sp}`);
      return out;
    } catch (err) {
      try { db.exec(`rollback to ${sp}`); db.exec(`release ${sp}`); } catch { /* connection already rolled back */ }
      throw err;
    } finally {
      depth.set(db, d);
    }
  }

  db.exec('begin immediate');
  depth.set(db, 1);
  try {
    const out = fn();
    db.exec('commit');
    return out;
  } catch (err) {
    try { db.exec('rollback'); } catch { /* nothing to roll back */ }
    throw err;
  } finally {
    depth.set(db, 0);
  }
}

export const inTransaction = (db) => (depth.get(db) ?? 0) > 0;
