// Database interface. Deliberately synchronous: node:sqlite and Cloudflare Durable Object
// SQLite storage are both synchronous, so wallet transactions can never interleave.

export type Param = string | number | bigint | null | Uint8Array;

export interface Db {
  all<T = any>(sql: string, ...params: unknown[]): T[];
  get<T = any>(sql: string, ...params: unknown[]): T | undefined;
  run(sql: string, ...params: unknown[]): { changes: number };
  exec(sql: string): void;
  /** Runs fn in a transaction (nested calls use savepoints). Rolls back if fn throws. */
  tx<T>(fn: () => T): T;
  close(): void;
}

/** Normalise JS values for SQLite: booleans to 0/1, undefined to null, objects to JSON. */
export function norm(params: unknown[]): Param[] {
  return params.map((p) => {
    if (p === undefined || p === null) return null;
    if (typeof p === 'boolean') return p ? 1 : 0;
    if (typeof p === 'number' || typeof p === 'string' || typeof p === 'bigint') return p;
    if (p instanceof Uint8Array) return p;
    return JSON.stringify(p);
  });
}

export function parseJson<T>(v: unknown, fallback: T): T {
  if (typeof v !== 'string' || !v) return fallback;
  try {
    return JSON.parse(v) as T;
  } catch {
    return fallback;
  }
}
