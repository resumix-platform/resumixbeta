// Nightly database backup: a consistent copy with VACUUM INTO, keeping the last 14 days.
// Usage: DATABASE_PATH=/var/lib/resumix/resumix.db node scripts/backup.ts [backupDir]
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, readdirSync, rmSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';

const dbPath = process.env.DATABASE_PATH || 'data/resumix.db';
const dir = process.argv[2] || join(dirname(dbPath), 'backups');
const keep = Number(process.env.BACKUP_KEEP_DAYS || 14);
if (!existsSync(dbPath)) { console.error(`No database at ${dbPath}`); process.exit(1); }
mkdirSync(dir, { recursive: true });

const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
const out = join(dir, `resumix-${stamp}.db`);
const db = new DatabaseSync(dbPath);
db.exec(`VACUUM INTO '${out.replace(/'/g, "''")}'`);
db.close();

const check = new DatabaseSync(out, { readOnly: true });
const ok = (check.prepare('PRAGMA integrity_check').get() as { integrity_check: string }).integrity_check;
check.close();
if (ok !== 'ok') { console.error(`Backup failed its integrity check: ${ok}`); process.exit(1); }

const files = readdirSync(dir).filter((f) => /^resumix-.*\.db$/.test(f)).sort();
for (const f of files.slice(0, Math.max(0, files.length - keep))) rmSync(join(dir, f));
console.log(`Backed up to ${out} (${Math.min(files.length, keep)} kept)`);
