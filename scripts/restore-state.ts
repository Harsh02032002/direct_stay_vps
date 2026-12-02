/**
 * Restore PMS data from a backup made by scripts/backup-state.ts.
 *
 * DRY RUN (default, changes nothing — shows what would be restored):
 *   npx tsx scripts/restore-state.ts /root/db-backups/<timestamp> --hotel hotel-123
 *   npx tsx scripts/restore-state.ts /root/db-backups/<timestamp> --full
 *
 * APPLY (stop the app first so it does not overwrite the restore from its RAM cache):
 *   pm2 stop directstay-pms
 *   npx tsx scripts/restore-state.ts /root/db-backups/<timestamp> --hotel hotel-123 --apply --server-stopped
 *   pm2 start directstay-pms
 *
 * --hotel <id>  Replaces ONLY that hotel's records (bookings, check-ins, invoices, rooms, guests…) with the backup's
 *               copy; every other hotel stays as it is now. Matching documents in other collections are upserted.
 * --full        Replaces the whole FULL_PMS_BACKUP document and upserts every document of every collection from the
 *               backup (documents created after the backup are kept, nothing is deleted).
 *
 * Before applying, the current FULL_PMS_BACKUP is copied to `pms_state_snapshots` so the restore itself can be undone.
 */
import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import readline from 'node:readline';
import { MongoClient, BSON } from 'mongodb';
import { mergeHotelFromBackup, saveStateSnapshot, STATE_SNAPSHOT_COLLECTION } from '../src/server/stateBackup';

const SKIP_COLLECTIONS = new Set(['pms_app_state', STATE_SNAPSHOT_COLLECTION]);

async function readEjsonGz(file: string): Promise<any[]> {
  const docs: any[] = [];
  const rl = readline.createInterface({ input: fs.createReadStream(file).pipe(zlib.createGunzip()), crlfDelay: Infinity });
  for await (const line of rl) {
    if (line.trim()) docs.push(BSON.EJSON.parse(line, { relaxed: false }));
  }
  return docs;
}

function parseArgs() {
  const args = process.argv.slice(2);
  const dir = args.find((a) => !a.startsWith('--'));
  const hotelIdx = args.indexOf('--hotel');
  return {
    dir,
    hotelId: hotelIdx >= 0 ? args[hotelIdx + 1] : '',
    full: args.includes('--full'),
    apply: args.includes('--apply'),
    serverStopped: args.includes('--server-stopped'),
  };
}

async function main() {
  const opt = parseArgs();
  if (!opt.dir || (!opt.hotelId && !opt.full) || (opt.hotelId && opt.full)) {
    console.log('Usage: npx tsx scripts/restore-state.ts <backupDir> (--hotel <hotelId> | --full) [--apply --server-stopped]');
    process.exit(1);
  }
  if (opt.apply && !opt.serverStopped) {
    console.error('Refusing to apply: stop the app first (pm2 stop directstay-pms) and pass --server-stopped.');
    process.exit(1);
  }
  const stateFile = path.join(opt.dir, 'pms_app_state.ejson.gz');
  if (!fs.existsSync(stateFile)) throw new Error(`Not a backup folder (missing ${stateFile})`);
  const backupStateDoc = (await readEjsonGz(stateFile)).find((d) => d._id === 'FULL_PMS_BACKUP');
  if (!backupStateDoc?.data) throw new Error('Backup has no FULL_PMS_BACKUP document');

  const uri = process.env.MONGODB_URI;
  if (!uri) throw new Error('MONGODB_URI is not set (.env)');
  const client = new MongoClient(uri, { serverSelectionTimeoutMS: 20000 });
  await client.connect();
  try {
    const db = client.db();
    const current = await db.collection('pms_app_state').findOne({ _id: 'FULL_PMS_BACKUP' as any });
    const currentData: any = current?.data || {};
    const nextRevision = Number(currentData._stateRevision || 0) + 1;

    let nextData: any;
    if (opt.full) {
      nextData = { ...backupStateDoc.data };
      console.log(`FULL restore of FULL_PMS_BACKUP from backup revision ${backupStateDoc.data._stateRevision} (current ${currentData._stateRevision}).`);
    } else {
      const plan = mergeHotelFromBackup(currentData, backupStateDoc.data, opt.hotelId);
      if (plan.changes.length === 0) {
        console.log(`Hotel "${opt.hotelId}" not found in backup or current state; nothing to do.`);
        return;
      }
      console.log(`Hotel "${opt.hotelId}" — records now → records after restore:`);
      for (const c of plan.changes) console.log(`  ${c.key.padEnd(28)} ${String(c.currentCount).padStart(6)} → ${c.restoredCount}`);
      nextData = plan.data;
    }
    nextData._stateRevision = nextRevision;

    const collectionFiles = fs
      .readdirSync(opt.dir)
      .filter((f) => f.endsWith('.ejson.gz'))
      .map((f) => f.replace(/\.ejson\.gz$/, ''))
      .filter((n) => !SKIP_COLLECTIONS.has(n));
    const perCollection: Array<{ name: string; docs: any[] }> = [];
    for (const name of collectionFiles) {
      const all = await readEjsonGz(path.join(opt.dir, `${name}.ejson.gz`));
      const docs = opt.full
        ? all
        : name === 'media_blobs'
        ? all // images referenced by the hotel's records; inserted only if missing
        : all.filter((d) => String(d.hotelId || (name === 'hotels' ? d.id : '')) === opt.hotelId);
      if (docs.length > 0) perCollection.push({ name, docs });
    }
    for (const c of perCollection) console.log(`  collection ${c.name.padEnd(28)} ${c.docs.length} docs to upsert`);

    if (!opt.apply) {
      console.log('\nDRY RUN — nothing was changed. Re-run with --apply --server-stopped to restore.');
      return;
    }

    const snapId = await saveStateSnapshot(db, `before-restore__${new Date().toISOString()}`);
    console.log(`Saved current state to ${STATE_SNAPSHOT_COLLECTION}/${snapId}`);

    await db.collection('pms_app_state').replaceOne(
      { _id: 'FULL_PMS_BACKUP' as any },
      { _id: 'FULL_PMS_BACKUP' as any, data: nextData, updatedAt: new Date().toISOString() },
      { upsert: true }
    );
    for (const c of perCollection) {
      const col = db.collection(c.name);
      const ops = c.docs.map((d) =>
        c.name === 'media_blobs' || c.name === 'audit_logs'
          ? { updateOne: { filter: { _id: d._id }, update: { $setOnInsert: d }, upsert: true } }
          : { replaceOne: { filter: { _id: d._id }, replacement: d, upsert: true } }
      );
      for (let i = 0; i < ops.length; i += 500) await col.bulkWrite(ops.slice(i, i + 500) as any, { ordered: false });
    }
    console.log(`✅ Restore applied (new state revision ${nextRevision}). Start the app: pm2 start directstay-pms`);
  } finally {
    await client.close();
  }
}

main().catch((err) => {
  console.error('❌ Restore failed:', err?.message || err);
  process.exit(1);
});
