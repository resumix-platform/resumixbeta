// A stand-in for Durable Object SQLite storage, built on node:sqlite, so the whole test suite can
// run through the Cloudflare adapter. Like the real thing it refuses BEGIN/SAVEPOINT in exec and
// only allows transactions through transactionSync (and, to keep the adapter honest, not nested).
import { DatabaseSync } from 'node:sqlite';
import type { DoStorage } from '../src/db/do-sql.ts';

export function fakeDoStorage(): DoStorage {
  const raw = new DatabaseSync(':memory:');
  raw.exec('PRAGMA foreign_keys = ON');
  let inTx = false;
  return {
    sql: {
      exec(query: string, ...bindings: unknown[]) {
        if (/^\s*(BEGIN|COMMIT|ROLLBACK|SAVEPOINT|RELEASE)\b/i.test(query)) throw new Error('Durable Objects do not allow transaction statements in exec');
        const multi = query.trim().replace(/;\s*$/, '').includes(';');
        if (multi) {
          if (bindings.length) throw new Error('fake: bindings with several statements are not supported');
          raw.exec(query);
          return { toArray: () => [] };
        }
        const result = raw.prepare(query).all(...(bindings as any[]));
        return { toArray: () => result };
      },
    },
    transactionSync<T>(fn: () => T): T {
      if (inTx) throw new Error('fake: nested transactionSync');
      inTx = true;
      raw.exec('BEGIN');
      try {
        const out = fn();
        raw.exec('COMMIT');
        return out;
      } catch (e) {
        raw.exec('ROLLBACK');
        throw e;
      } finally {
        inTx = false;
      }
    },
  };
}
