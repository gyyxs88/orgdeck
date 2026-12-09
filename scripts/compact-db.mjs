import { statSync } from 'node:fs';
import { resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { HubDatabase } from '../src/db.mjs';

const args = process.argv.slice(2);
const dbArg = args.find(a => !a.startsWith('-'));
if (!dbArg) {
  console.error('Usage: node scripts/compact-db.mjs <path-to-hub.sqlite> [--no-vacuum] [--verify]');
  process.exit(1);
}
const doVacuum = !args.includes('--no-vacuum');
const doVerify = args.includes('--verify');
const dbPath = resolve(dbArg);

const sizeBefore = statSync(dbPath).size;
const t0 = performance.now();
const db = new HubDatabase(dbPath, { exclusive: true });
try {
  const result = db.compactLargeEvents({ verify: doVerify });
  const orphans = db.pruneOrphanBlobs();
  if (doVacuum) {
    db.sqlite.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    db.sqlite.exec('VACUUM');
  }
  let verifiedRuns = 0;
  if (doVerify) {
    const check = db.sqlite.prepare('PRAGMA quick_check').get();
    if (Object.values(check)[0] !== 'ok') throw new Error('PRAGMA quick_check failed');
    const blobRuns = db.sqlite.prepare('SELECT DISTINCT run_id FROM event_blob_refs').all();
    for (const { run_id } of blobRuns) {
      const refs = db.sqlite.prepare(
        'SELECT event_id, field_path, blob_hash FROM event_blob_refs WHERE run_id = ?'
      ).all(run_id);
      const hydrated = db.listEvents(run_id);
      const byId = new Map(hydrated.map(ev => [ev.id, JSON.parse(ev.payload_json)]));
      for (const ref of refs) {
        const root = byId.get(ref.event_id);
        const segments = JSON.parse(ref.field_path);
        let cur = root;
        for (const seg of segments) cur = cur?.[seg];
        if (typeof cur !== 'string') {
          throw new Error(`Unresolved blob reference in run ${run_id} event ${ref.event_id} path ${ref.field_path}`);
        }
      }
      verifiedRuns++;
    }
  }
  const blobStats = db.sqlite.prepare(
    'SELECT COUNT(*) AS blobs, COALESCE(SUM(raw_bytes),0) AS raw_bytes, COALESCE(SUM(LENGTH(data)),0) AS comp_bytes FROM event_blobs'
  ).get();
  db.sqlite.exec('PRAGMA locking_mode = NORMAL');
  db.close();
  const sizeAfter = statSync(dbPath).size;
  const elapsedSec = ((performance.now() - t0) / 1000).toFixed(2);
  console.log(JSON.stringify({
    dbPath,
    elapsedSec: Number(elapsedSec),
    sizeBeforeMB: Number((sizeBefore / 1048576).toFixed(2)),
    sizeAfterMB: Number((sizeAfter / 1048576).toFixed(2)),
    savedPercent: Number(((1 - sizeAfter / sizeBefore) * 100).toFixed(1)),
    ...result,
    orphansPruned: orphans,
    blobsCount: blobStats.blobs,
    blobsRawMB: Number((blobStats.raw_bytes / 1048576).toFixed(2)),
    blobsCompressedMB: Number((blobStats.comp_bytes / 1048576).toFixed(2)),
    verifiedRuns,
  }, null, 2));
} catch (error) {
  try { db.close(); } catch { /* ignore */ }
  console.error(error);
  process.exit(1);
}
