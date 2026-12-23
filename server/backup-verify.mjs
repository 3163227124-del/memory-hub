import { DatabaseSync } from 'node:sqlite'
import { parentPort, workerData } from 'node:worker_threads'
import { backupError, checkSidecars, operationError, originQuery, regularFile, identity } from './backup-files.mjs'

const { path, sourceId, normalize, fileIdentity } = workerData
let result = null
try {
  if (identity(regularFile(path)) !== fileIdentity) throw backupError('副本文件已被替换', 409)
  checkSidecars(path, normalize)
  const db = new DatabaseSync(path, { readOnly: !normalize, timeout: 5000 })
  try {
    db.exec('PRAGMA trusted_schema=OFF')
    if (normalize && db.prepare('PRAGMA journal_mode=DELETE').get().journal_mode !== 'delete') {
      throw backupError('无法将快照保存为独立 SQLite 文件')
    }
    if (db.prepare(originQuery).get()?.source_id !== sourceId) throw backupError('副本不属于本机数据库', 409)
    const rows = db.prepare('PRAGMA integrity_check(1)').all()
    if (rows.length !== 1 || rows[0].integrity_check !== 'ok') throw backupError('SQLite 完整性校验失败', 409)
  } finally { db.close() }
  checkSidecars(path)
} catch (error) {
  const failure = [11, 26].includes(error.errcode & 255)
    ? backupError('SQLite 副本损坏或格式无效', 409)
    : operationError(error, 'SQLite 副本校验失败')
  result = { detail: failure.publicMessage, status: failure.statusCode }
}
parentPort.postMessage(result)
