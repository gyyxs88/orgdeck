import { existsSync, realpathSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const [srcArg, dstArg] = process.argv.slice(2);
if (!srcArg || !dstArg) {
  console.error('Usage: node scripts/snapshot-db.mjs <src-db> <dst-db>');
  process.exit(1);
}

const srcPath = resolve(srcArg);
const dstPath = resolve(dstArg);

const norm = p => (process.platform === 'win32' ? p.toLowerCase() : p);
let sameTarget = norm(srcPath) === norm(dstPath);
if (!sameTarget && existsSync(srcPath) && existsSync(dstPath)) {
  try {
    sameTarget = norm(realpathSync(srcPath)) === norm(realpathSync(dstPath));
  } catch { /* ignore */ }
}
if (sameTarget) {
  console.error('Refusing to snapshot: destination path matches source database path.');
  process.exit(2);
}

rmSync(dstPath, { force: true });

const src = new DatabaseSync(srcPath, { readOnly: false });
try {
  src.exec('PRAGMA busy_timeout = 15000');
  src.prepare('VACUUM INTO ?').run(dstPath);
} catch (error) {
  rmSync(dstPath, { force: true });
  throw error;
} finally {
  src.close();
}

const verify = new DatabaseSync(dstPath, { readOnly: true });
try {
  const row = verify.prepare('PRAGMA quick_check').get();
  const status = row ? Object.values(row)[0] : '';
  if (status !== 'ok') {
    throw new Error('PRAGMA quick_check failed: ' + status);
  }
} catch (error) {
  verify.close();
  rmSync(dstPath, { force: true });
  throw error;
}
verify.close();
