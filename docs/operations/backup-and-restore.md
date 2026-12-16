# Backup and restore

HelpHarbor keeps all of its state in MongoDB. Redis holds only rebuildable
data (BullMQ queues, rate-limit windows, presence, the Socket.IO adapter), so
a backup is a backup of the database.

| Copy | What | Where it comes from |
|---|---|---|
| Provider snapshots | Whole cluster, point in time | Atlas backups of the hosted cluster (see [staging](staging.md)); restored from the Atlas console into a new cluster |
| Logical backup | Every HelpHarbor collection except `sessions`, as canonical Extended JSON | `pnpm --filter @helpharbor/api db:backup <dir>` |

The logical backup is provider-independent, can be checked without a database,
and is what the restore drill below uses.

## Format

`<dir>/manifest.json` (`helpharbor-backup/1`: time, source database, excluded
collections, and per collection its file, document count and SHA-256) plus one
`<collection>.ejson.jsonl` file per collection: one canonical Extended JSON
document per line, sorted by `_id`. Canonical EJSON keeps every BSON type
(ObjectId, Date, Long, Binary), so a restore writes back identical documents.
Files are created `0600` in a `0700` directory; the manifest is written last,
so a backup interrupted halfway has no manifest and is refused.

`sessions` is never backed up: sessions are credentials (hashed bearer
tokens), and after a restore everyone signs in again.

## Commands

Run after `pnpm --filter @helpharbor/api build` (or inside the API image, as
`node dist/database/backup-cli.js …`). `MONGODB_URI` names the database.

| Command | Does | Exit codes |
|---|---|---|
| `db:backup <dir>` | Writes the backup | 0 done, 2 usage/connection error |
| `db:backup:verify <dir>` | Re-hashes every file against the manifest; needs no database | 0 intact, 1 damaged, 2 usage error |
| `db:restore <dir>` | Verifies the backup, creates collections, validators and indexes, inserts every document (validated on write), then recomputes every digest | 0 restored and identical, 1 refused or different, 2 usage/connection error |

A restore refuses:

- a backup whose files do not match the manifest (tampered, truncated or
  missing), or whose manifest names anything but HelpHarbor collections — before
  writing anything;
- a target database that already holds any document — a restore never merges
  into live data. Restore into a new database and point `MONGODB_URI` at it.

## Restore drill

`apps/api/test/backup-restore.e2e.spec.ts` runs the drill on every test run:

1. Seed a database with the demo workspaces, users, macros and the 400-ticket
   synthetic dataset, plus a live session.
2. Back it up; the manifest digests equal digests computed from the live
   database, and `sessions` is not in it.
3. Restore into a new database; every collection's count and SHA-256 equal the
   source's, no session exists, every declared index is present
   (`inspectIndexes`).
4. Start the API on the restored database, sign in as a demo agent and read the
   ticket queue.
5. A changed ticket line, a truncated file, a deleted file, a missing manifest
   and a manifest entry outside the collection list are each reported by
   `verify`; a restore of the tampered backup writes nothing; restoring into a
   database with data is refused.

### Drill against a real server

Recorded 2026-12-16 on a local `mongod` 7.0 replica set (`--replSet rs0`), API
built from this commit:

```sh
MONGODB_URI=mongodb://127.0.0.1:27050/helpharbor?replicaSet=rs0 pnpm --filter @helpharbor/api seed
MONGODB_URI=… pnpm --filter @helpharbor/api db:backup /tmp/hh-drill
pnpm --filter @helpharbor/api db:backup:verify /tmp/hh-drill
MONGODB_URI=mongodb://127.0.0.1:27050/helpharbor_restored?replicaSet=rs0 pnpm --filter @helpharbor/api db:restore /tmp/hh-drill
MONGODB_URI=…/helpharbor_restored… pnpm --filter @helpharbor/api db:indexes:check
```

| Step | Result |
|---|---|
| Seed | 3 workspaces, macros, SLA calendars/policies, 400 synthetic tickets, 1,089 messages, 160 customers |
| Backup | 3,714 documents in 20 collections, 278 ms, 1.8 MB |
| Verify | intact (exit 0) |
| Restore into `helpharbor_restored` | 3,714 documents, 1.1 s, every digest matches (exit 0) |
| Index check on the restored database | 21 collections, 42 indexes match (exit 0) |
| Second restore into the same database | refused: not empty (exit 1) |
| Verify after changing one character of a ticket line | `tickets: SHA-256 differs from the manifest` (exit 1) |

Recovery point = the backup's `createdAt`; recovery time for this data set is
about one second plus the API restart. Not rehearsed yet: a Redis outage and
an Atlas snapshot restore (needs a cloud account).

## After a restore

- Point the API at the restored database and restart it; every user signs in
  again.
- Redis can start empty: queued triage jobs whose suggestion is still
  `pending` are visible as stuck in `GET /api/v1/jobs` and can be retried;
  the SLA breach checker and outbox relay pick up from the database on their
  next tick (outbox entries without `publishedAt` are re-sent, at least once).
- Anything written after the backup was taken is lost; compare the manifest's
  `createdAt` with the incident time.
