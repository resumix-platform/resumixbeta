// node:sqlite adapter for the Db interface.
import { DatabaseSync } from 'node:sqlite';
import { type Db, norm } from './db.ts';
import { migrate } from './schema.ts';

export function openSqlite(path = ':memory:'): Db {
  const raw = new DatabaseSync(path);
  raw.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
  const cache = new Map<string, any>();
  const stmt = (sql: string) => {
    let s = cache.get(sql);
    if (!s) {
      s = raw.prepare(sql);
      cache.set(sql, s);
    }
    return s;
  };
  let depth = 0;
  const db: Db = {
    all: (sql, ...p) => stmt(sql).all(...norm(p)) as any[],
    get: (sql, ...p) => stmt(sql).get(...norm(p)) as any,
    run: (sql, ...p) => {
      const r = stmt(sql).run(...norm(p));
      return { changes: Number(r.changes) };
    },
    exec: (sql) => raw.exec(sql),
    tx<T>(fn: () => T): T {
      const sp = `sp${depth}`;
      if (depth === 0) raw.exec('BEGIN IMMEDIATE');
      else raw.exec(`SAVEPOINT ${sp}`);
      depth++;
      try {
        const out = fn();
        if (out && typeof (out as any).then === 'function') {
          throw new Error('db.tx callback must be synchronous');
        }
        depth--;
        if (depth === 0) raw.exec('COMMIT');
        else raw.exec(`RELEASE ${sp}`);
        return out;
      } catch (e) {
        depth--;
        if (depth === 0) raw.exec('ROLLBACK');
        else raw.exec(`ROLLBACK TO ${sp}; RELEASE ${sp}`);
        throw e;
      }
    },
    close: () => raw.close(),
  };
  migrate(db);
  return db;
}
