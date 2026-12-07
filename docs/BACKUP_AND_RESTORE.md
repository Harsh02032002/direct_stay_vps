# DirectStay — Backup & Restore

`FULL_PMS_BACKUP` is the **live** data document, not a backup. If data is deleted or overwritten there, it is gone
everywhere. Real backups are separate copies taken on a schedule.

## 1. Daily backup (VPS)

Read-only — never changes the database.

```bash
cd /opt/directstay
npx tsx scripts/backup-state.ts            # one backup now
```

Creates `/root/db-backups/<timestamp>/` with one `<collection>.ejson.gz` per collection (FULL_PMS_BACKUP, bookings,
audit_logs, media_blobs, custom_guests, …) and `manifest.json`. Backups older than 30 days are deleted
(`BACKUP_KEEP_DAYS`, `BACKUP_DIR` env vars change this).
`idempotency_keys` (temporary, auto-expiring API response copies) and `pms_sessions` (login tokens) are skipped
by default; set `BACKUP_SKIP=` (empty) to include everything.

Run it every night (`crontab -e` on the VPS):

```
17 3 * * * cd /opt/directstay && /usr/bin/npx tsx scripts/backup-state.ts >> /root/db-backups/backup.log 2>&1
```

**Keep a copy off the VPS** (if the VPS dies, its backups die too), e.g. weekly from your computer:

```
scp -r root@<vps-ip>:/root/db-backups/<timestamp> .
```

If you can afford it, an Atlas M10+ cluster with Continuous Backup gives point-in-time restore on top of this.

## 2. Restore

Always do a dry run first — it only prints what would change.

```bash
# One hotel back to the state of a backup (other hotels untouched)
npx tsx scripts/restore-state.ts /root/db-backups/<timestamp> --hotel <hotelId>

# Whole database back to a backup (documents created later are kept, nothing is deleted)
npx tsx scripts/restore-state.ts /root/db-backups/<timestamp> --full
```

To apply, stop the app first (it keeps data in RAM and would overwrite the restore):

```bash
pm2 stop directstay-pms
npx tsx scripts/restore-state.ts /root/db-backups/<timestamp> --hotel <hotelId> --apply --server-stopped
pm2 start directstay-pms
```

Before applying, the current `FULL_PMS_BACKUP` is copied into the `pms_state_snapshots` collection, so a restore
can itself be undone.

## 3. Migration snapshots

Any startup migration that moves data out of `FULL_PMS_BACKUP` (audit logs → `audit_logs`, images →
`media_blobs`, guest lists → `custom_guests`) first saves the full document to `pms_state_snapshots`
(one per migration, e.g. `migrate-audit-logs-v1`) and copies data before removing it from the state document.
Nothing is ever deleted.
