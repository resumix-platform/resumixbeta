// Cloudflare Durable Object SQLite adapter for the Db interface. The storage API is synchronous,
// like node:sqlite, so the domain code runs unchanged. Durable Objects refuse BEGIN and SAVEPOINT;
// transactions go through storage.transactionSync, and a nested tx joins the outer one.
import { type Db, norm } from './db.ts';
import { migrate } from './schema.ts';

export type SqlCursor = { toArray(): any[] };
export type DoStorage = {
  sql: { exec(query: string, ...bindings: unknown[]): SqlCursor };
  transactionSync<T>(fn: () => T): T;
};

export function openDoSql(storage: DoStorage): Db {
  let depth = 0;
  // Cursors are lazy: always drain them so the statement has fully run before we go on.
  const rows = (sql: string, p: unknown[]) => storage.sql.exec(sql, ...norm(p)).toArray();
  const db: Db = {
    all: (sql, ...p) => rows(sql, p),
    get: (sql, ...p) => rows(sql, p)[0],
    run: (sql, ...p) => {
      rows(sql, p);
      const c = storage.sql.exec('SELECT changes() AS n').toArray()[0];
      return { changes: Number(c?.n ?? 0) };
    },
    exec: (sql) => { storage.sql.exec(sql).toArray(); },
    tx<T>(fn: () => T): T {
      if (depth > 0) return fn(); // joins the outer transaction; a throw rolls back all of it
      return storage.transactionSync(() => {
        depth++;
        try {
          const out = fn();
          if (out && typeof (out as any).then === 'function') throw new Error('db.tx callback must be synchronous');
          return out;
        } finally {
          depth--;
        }
      });
    },
    close: () => {},
  };
  migrate(db);
  return db;
}
