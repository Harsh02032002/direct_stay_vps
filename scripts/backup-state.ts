/**
 * Read-only daily backup of the whole PMS database (FULL_PMS_BACKUP + every collection).
 *
 *   npx tsx scripts/backup-state.ts            # writes to $BACKUP_DIR (default /root/db-backups)
 *
 * Output: <BACKUP_DIR>/<timestamp>/<collection>.ejson.gz (one Extended-JSON document per line, so ObjectIds,
 * dates and binary media survive a restore) + manifest.json. Backups older than $BACKUP_KEEP_DAYS (default 30)
 * are removed. This script NEVER writes to MongoDB.
 *
 * Cron (VPS, every night at 03:17):
 *   17 3 * * * cd /opt/directstay && /usr/bin/npx tsx scripts/backup-state.ts >> /root/db-backups/backup.log 2>&1
 */
import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { MongoClient, BSON } from 'mongodb';

const BACKUP_DIR = process.env.BACKUP_DIR || '/root/db-backups';
const KEEP_DAYS = Math.max(1, Number(process.env.BACKUP_KEEP_DAYS || 30));
// Not business data, so not backed up by default: idempotency_keys holds temporary copies of API responses (large,
// auto-expiring) and pms_sessions holds login tokens (must not sit in backup files). Override with BACKUP_SKIP.
const SKIP = new Set(
  String(process.env.BACKUP_SKIP ?? 'idempotency_keys,pms_sessions')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
);

async function dumpCollection(col: any, outFile: string): Promise<number> {
  const gz = zlib.createGzip({ level: 6 });
  const out = fs.createWriteStream(outFile);
  gz.pipe(out);
  let count = 0;
  for await (const doc of col.find({})) {
    const line = BSON.EJSON.stringify(doc, { relaxed: false }) + '\n';
    if (!gz.write(line)) await new Promise((r) => gz.once('drain', r));
    count++;
  }
  gz.end();
  await new Promise<void>((resolve, reject) => {
    out.on('finish', () => resolve());
    out.on('error', reject);
  });
  return count;
}

function pruneOldBackups() {
  if (!fs.existsSync(BACKUP_DIR)) return;
  const cutoff = Date.now() - KEEP_DAYS * 24 * 60 * 60 * 1000;
  for (const name of fs.readdirSync(BACKUP_DIR)) {
    const full = path.join(BACKUP_DIR, name);
    if (!/^\d{4}-\d{2}-\d{2}T/.test(name)) continue;
    const st = fs.statSync(full);
    if (st.isDirectory() && st.mtimeMs < cutoff) {
      fs.rmSync(full, { recursive: true, force: true });
      console.log(`Removed old backup ${name}`);
    }
  }
}

async function main() {
  const uri = process.env.MONGODB_URI;
  if (!uri) throw new Error('MONGODB_URI is not set (.env)');
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const dir = path.join(BACKUP_DIR, stamp);
  fs.mkdirSync(dir, { recursive: true });

  const client = new MongoClient(uri, { serverSelectionTimeoutMS: 20000 });
  await client.connect();
  try {
    const db = client.db();
    const collections = (await db.listCollections({}, { nameOnly: true }).toArray())
      .map((c) => c.name)
      .filter((n) => !n.startsWith('system.') && !SKIP.has(n))
      .sort();
    if (SKIP.size > 0) console.log(`Skipping (not business data): ${Array.from(SKIP).join(', ')}`);
    const manifest: any = {
      database: db.databaseName,
      takenAt: new Date().toISOString(),
      skipped: Array.from(SKIP),
      collections: {},
    };
    for (const name of collections) {
      const file = path.join(dir, `${name}.ejson.gz`);
      const started = Date.now();
      const count = await dumpCollection(db.collection(name), file);
      manifest.collections[name] = { documents: count, bytes: fs.statSync(file).size };
      console.log(
        `  ${name.padEnd(32)} ${String(count).padStart(7)} docs  ${(manifest.collections[name].bytes / 1048576).toFixed(2)} MB  ${((Date.now() - started) / 1000).toFixed(1)}s`
      );
    }
    // Only the revision fields (the full document was already saved above)
    const state = await db
      .collection('pms_app_state')
      .findOne({ _id: 'FULL_PMS_BACKUP' as any }, { projection: { updatedAt: 1, 'data._stateRevision': 1 } });
    manifest.stateRevision = Number((state as any)?.data?._stateRevision || 0);
    manifest.stateUpdatedAt = (state as any)?.updatedAt || null;
    fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2));
    console.log(`✅ Backup complete: ${dir} (state revision ${manifest.stateRevision})`);
  } finally {
    await client.close();
  }
  pruneOldBackups();
}

main().catch((err) => {
  console.error('❌ Backup failed:', err?.message || err);
  process.exit(1);
});
