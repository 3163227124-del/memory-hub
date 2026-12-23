import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { transaction } from './db.js'
import { check } from './util.js'
import { checkSidecars, directoryAt, originQuery, regularFile, reserveFile, uuid } from './backup-files.mjs'

const applicationId = 0x4d48424b
const schema = `
  CREATE TABLE backup_plan (
    singleton INTEGER PRIMARY KEY CHECK(singleton=1),
    source_id TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 0 CHECK(enabled IN (0,1)),
    interval_hours INTEGER NOT NULL DEFAULT 6 CHECK(interval_hours IN (1,6,24,168)),
    keep INTEGER NOT NULL DEFAULT 14 CHECK(keep BETWEEN 1 AND 100),
    next_at INTEGER,
    CHECK((enabled=0)=(next_at IS NULL))
  ) STRICT;
  CREATE TABLE backup_history (
    seq INTEGER PRIMARY KEY,
    id TEXT NOT NULL UNIQUE,
    at INTEGER NOT NULL,
    kind TEXT NOT NULL CHECK(kind IN ('manual','scheduled','catchup')),
    status TEXT NOT NULL CHECK(status IN ('running','ok','failed','invalid')),
    bytes INTEGER,
    sha256 TEXT,
    error TEXT,
    file_identity TEXT,
    fingerprint TEXT
  ) STRICT;
  CREATE UNIQUE INDEX backup_one_running ON backup_history(status) WHERE status='running';
`

function sourceId(db) {
  const found = db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='memory_hub_backup_origin'").get()
  if (!found) return null
  const id = db.prepare(originQuery).get()?.source_id
  check(uuid.test(id), '源库备份标识无效', 409)
  return id
}

function ensureSourceId(db) {
  const existing = sourceId(db)
  if (existing) return existing
  check(!db.isTransaction, '源库正在写入，请稍后初始化备份', 409)
  // Commit the source identity durably before publishing a catalog that needs it.
  const { synchronous } = db.prepare('PRAGMA synchronous').get()
  if (synchronous < 2) db.exec('PRAGMA synchronous=FULL')
  try {
    return transaction(db, () => {
      db.exec(`CREATE TABLE IF NOT EXISTS memory_hub_backup_origin (
        singleton INTEGER PRIMARY KEY CHECK(singleton=1), source_id TEXT NOT NULL
      ) STRICT`)
      db.prepare('INSERT OR IGNORE INTO memory_hub_backup_origin VALUES (1,?)').run(randomUUID())
      return sourceId(db)
    })
  } finally {
    if (synchronous < 2) db.exec(`PRAGMA synchronous=${synchronous}`)
  }
}

// This separate SQLite file holds only an OS-backed write lock. It never
// contains a live transaction's catalog changes or a PID-based lease.
export function tryBackupLock(directory, create = false) {
  if (!directoryAt(directory, create)) return undefined
  const path = join(directory, 'run.lock')
  if (!regularFile(path, true)) {
    if (!create) return undefined
    try { reserveFile(path) }
    catch (error) { if (error.code !== 'EEXIST') throw error }
  }
  check(regularFile(path).size === 0n, '备份锁文件冲突', 409)
  // A competing SQLite connection can have a rollback journal open. This
  // lock file holds no data, while published snapshots must be standalone.
  regularFile(path + '-journal', true)
  check(!regularFile(path + '-wal', true) && !regularFile(path + '-shm', true), '备份锁文件不能使用 WAL', 409)
  const lock = new DatabaseSync(path)
  try {
    lock.exec('PRAGMA journal_mode=MEMORY; BEGIN IMMEDIATE')
    return lock
  } catch (error) {
    lock.close()
    if ((error.errcode & 255) === 5) return null
    throw error
  }
}

export function openCatalog(directory, db, create = false) {
  if (!directoryAt(directory)) return null
  const path = join(directory, 'catalog.sqlite')
  const info = regularFile(path, true)
  if (!info) {
    if (!create) return null
    reserveFile(path)
  } else if (info.size === 0n && !create) return null
  checkSidecars(path, true)
  const catalog = new DatabaseSync(path, { timeout: 5000 })
  try {
    catalog.exec('PRAGMA trusted_schema=OFF; PRAGMA synchronous=FULL')
    const appId = catalog.prepare('PRAGMA application_id').get().application_id
    if (appId === 0 && create && regularFile(path).size === 0n) {
      const id = ensureSourceId(db)
      transaction(catalog, () => {
        catalog.exec(schema + `PRAGMA application_id=${applicationId}`)
        catalog.prepare('INSERT INTO backup_plan(singleton,source_id) VALUES (1,?)').run(id)
      })
    } else check(appId === applicationId, '备份目录中的目录索引无法确认归属', 409)
    const plan = readPlan(catalog)
    check(plan && uuid.test(plan.source_id) && plan.source_id === sourceId(db), '备份目录属于其他数据库，请保留原副本', 409)
    return catalog
  } catch (error) {
    catalog.close()
    throw error
  }
}

export const readPlan = catalog => catalog.prepare('SELECT * FROM backup_plan WHERE singleton=1').get()
export const readHistory = catalog => catalog.prepare('SELECT * FROM backup_history ORDER BY seq DESC').all()
export const findRunning = catalog => catalog.prepare("SELECT * FROM backup_history WHERE status='running'").get()
