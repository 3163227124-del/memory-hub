import { randomUUID } from 'node:crypto'
import { constants, mkdirSync } from 'node:fs'
import { copyFile } from 'node:fs/promises'
import { join } from 'node:path'
import { backup, DatabaseSync } from 'node:sqlite'
import { transaction } from './db.js'
import { check } from './util.js'
import { backupError, checkSidecars, digestFile, directoryAt, fingerprint, identity, localFilename,
  operationError, originQuery, regularFile, removeOwnCopy, reserveFile, snapshotName, sqliteCheck, uuid } from './backup-files.mjs'
import { findRunning, openCatalog, readHistory, readPlan, tryBackupLock } from './backup-store.mjs'

const hour = 3_600_000
export const pollMs = 60_000
const defaults = { enabled: false, intervalHours: 6, keep: 14 }
const interrupted = '上次备份在发布前中断，请重试'
const unavailable = '内存数据库不支持文件备份'
const iso = value => new Date(value).toISOString()
const publicRow = (row, change) => ({ id: row.id, at: iso(row.at), kind: row.kind, status: row.status,
  bytes: row.bytes, sha256: row.sha256, error: row.error, ...change })

export function createBackups(db, { clock = Date.now } = {}) {
  const location = db.location()
  let filename, sourceIdentity, locationError
  if (location) {
    try {
      filename = localFilename(location)
      sourceIdentity = identity(regularFile(filename))
    } catch (error) { locationError = operationError(error, '无法确认源库路径') }
  }
  const directory = filename ? `${filename}.backups` : ''
  const snapshots = join(directory, 'snapshots')
  const restores = join(directory, 'restores')
  const active = new Set()
  let accepting = true

  function sourceFile() {
    if (locationError) throw locationError
    check(filename, unavailable, 409)
    check(localFilename(filename) === filename && identity(regularFile(filename)) === sourceIdentity,
      '源库文件已移动或被替换，请重启服务后检查', 409)
    return filename
  }

  function copyPaths(row) {
    check(uuid.test(row.id), '备份目录索引中的标识无效', 409)
    check(directoryAt(directory) && directoryAt(snapshots), '备份副本目录不存在', 409)
    const folder = join(snapshots, row.id)
    check(directoryAt(folder), '备份副本目录不存在', 409)
    return { folder, path: join(folder, snapshotName) }
  }

  function recordedCopy(row) {
    const { path } = copyPaths(row)
    checkSidecars(path)
    check(fingerprint(regularFile(path)) === row.fingerprint, '备份文件已变化，请重新校验', 409)
    return path
  }

  function describe(catalog) {
    const probe = catalog ? tryBackupLock(directory) : undefined
    const running = probe === null
    let plan, rows
    try {
      plan = catalog && readPlan(catalog)
      rows = catalog ? readHistory(catalog) : []
    } finally { probe?.close() }
    const history = []
    for (const row of rows) {
      if (row.status === 'running') {
        if (!running) history.push(publicRow(row, { status: 'failed', error: interrupted }))
      } else if (row.status === 'ok') {
        try {
          recordedCopy(row)
          history.push(publicRow(row))
        } catch (error) {
          history.push(publicRow(row, { status: 'invalid', error: operationError(error, '无法读取备份副本').publicMessage }))
        }
      } else history.push(publicRow(row))
    }
    return { ...(plan ? { enabled: Boolean(plan.enabled), intervalHours: plan.interval_hours, keep: plan.keep } : defaults),
      directory, nextAt: plan?.next_at != null ? iso(plan.next_at) : null, running, history,
      lastSuccess: history.find(row => row.status === 'ok')?.at ?? null }
  }

  function read(task) {
    if (!location) return task(null)
    sourceFile()
    const catalog = openCatalog(directory, db)
    try { return task(catalog) }
    finally { catalog?.close() }
  }

  function locked(task, options) {
    check(accepting, '本机服务正在关闭，备份操作已暂停', 503)
    const operation = withLock(task, options)
    active.add(operation)
    const release = () => active.delete(operation)
    operation.then(release, release)
    return operation
  }

  async function withLock(task, { automatic = false, create = true } = {}) {
    sourceFile()
    const lock = tryBackupLock(directory, create)
    if (lock === null) {
      if (automatic) return null
      throw backupError('另一个进程正在处理备份，请稍后重试', 409)
    }
    check(lock, '备份目录或锁文件不存在', 404)
    try {
      const catalog = openCatalog(directory, db, create)
      if (!catalog) {
        if (automatic) return null
        throw backupError('没有已登记的备份副本', 404)
      }
      try {
        recover(catalog)
        return await task(catalog)
      } finally { catalog.close() }
    } finally { lock.close() }
  }

  function discard(row) {
    if (!row.file_identity) return
    try {
      const { folder, path } = copyPaths(row)
      removeOwnCopy(folder, path, row.file_identity)
    } catch { /* Preserve files when their location or identity is uncertain. */ }
  }

  function recover(catalog) {
    const row = findRunning(catalog)
    if (!row) return
    discard(row)
    catalog.prepare("UPDATE backup_history SET status='failed',error=? WHERE id=?").run(interrupted, row.id)
  }

  function finish(catalog, row, copy, error) {
    transaction(catalog, () => {
      catalog.prepare('UPDATE backup_history SET status=?,bytes=?,sha256=?,error=?,fingerprint=? WHERE id=?')
        .run(copy ? 'ok' : 'failed', copy?.bytes ?? null, copy?.sha256 ?? null, error, copy?.fingerprint ?? null, row.id)
      const plan = readPlan(catalog)
      const completedAt = clock()
      if (plan.enabled && (row.kind !== 'manual' || (copy && plan.next_at <= completedAt))) {
        catalog.prepare('UPDATE backup_plan SET next_at=? WHERE singleton=1').run(completedAt + plan.interval_hours * hour)
      }
    })
  }

  async function inspect(row, sourceId) {
    const { path } = copyPaths(row)
    const actual = await digestFile(path, row.file_identity)
    check(actual.bytes === row.bytes && actual.sha256 === row.sha256, '备份副本的大小或 SHA-256 摘要不匹配', 409)
    await sqliteCheck(path, sourceId, row.file_identity)
    check(fingerprint(regularFile(path)) === actual.fingerprint, '校验时副本发生变化', 409)
    return { path, ...actual }
  }

  async function rotate(catalog, fresh, keep) {
    const registered = readHistory(catalog).filter(row => row.status === 'ok' && row.id !== fresh.id)
    let retained = 1
    for (const row of registered) {
      try {
        recordedCopy(fresh)
      } catch { return }
      try {
        recordedCopy(row)
        if (retained < keep) {
          retained++
          continue
        }
        const { folder, path } = copyPaths(row)
        const actual = await digestFile(path, row.file_identity)
        if (actual.bytes !== row.bytes || actual.sha256 !== row.sha256) continue
        recordedCopy(fresh)
        recordedCopy(row)
        removeOwnCopy(folder, path, row.file_identity)
        catalog.prepare('DELETE FROM backup_history WHERE id=?').run(row.id)
      } catch { /* Unknown, changed or inaccessible files are left for inspection. */ }
    }
  }

  async function run(catalog, kind) {
    const plan = readPlan(catalog)
    const row = { id: randomUUID(), at: clock(), kind, file_identity: null }
    catalog.prepare("INSERT INTO backup_history(id,at,kind,status) VALUES (?,?,?,'running')").run(row.id, row.at, row.kind)
    let copy
    try {
      directoryAt(directory)
      directoryAt(snapshots, true)
      const folder = join(snapshots, row.id)
      mkdirSync(folder, { mode: 0o700 })
      const path = join(folder, snapshotName)
      // The candidate stays unpublished until the catalog transaction records ok.
      row.file_identity = reserveFile(path)
      catalog.prepare('UPDATE backup_history SET file_identity=? WHERE id=?').run(row.file_identity, row.id)
      const origin = sourceFile()
      checkSidecars(origin, true)
      const source = new DatabaseSync(origin, { readOnly: true, timeout: 5000 })
      try {
        check(source.prepare(originQuery).get()?.source_id === plan.source_id, '源库归属已改变', 409)
        checkSidecars(path)
        await backup(source, path)
      } finally { source.close() }
      copyPaths(row)
      await sqliteCheck(path, plan.source_id, row.file_identity, { normalize: true })
      copy = await digestFile(path, row.file_identity)
    } catch (error) {
      const failure = operationError(error, '无法创建一致性 SQLite 快照')
      discard(row)
      finish(catalog, row, null, failure.publicMessage)
      throw failure
    }
    finish(catalog, row, copy, null)
    const fresh = { ...row, ...copy, status: 'ok', error: null }
    await rotate(catalog, fresh, plan.keep)
    return publicRow(fresh)
  }

  function findEntry(catalog, id) {
    const row = catalog.prepare('SELECT * FROM backup_history WHERE id=?').get(id)
    check(row, '备份记录不存在', 404)
    check(['ok', 'invalid'].includes(row.status), row.error || '没有可校验的备份副本', 409)
    return row
  }

  async function verify(catalog, row) {
    let copy
    try { copy = await inspect(row, readPlan(catalog).source_id) }
    catch (error) {
      if (error.statusCode === 409 || error.code === 'ENOENT') {
        const failure = operationError(error, '备份副本不可用')
        catalog.prepare("UPDATE backup_history SET status='invalid',error=? WHERE id=?").run(failure.publicMessage, row.id)
      }
      throw error
    }
    catalog.prepare("UPDATE backup_history SET status='ok',error=NULL,fingerprint=? WHERE id=?").run(copy.fingerprint, row.id)
    return copy
  }

  async function restore(catalog, id) {
    const row = findEntry(catalog, id)
    check(row.status === 'ok', row.error || '备份副本校验未通过', 409)
    const copy = await verify(catalog, row)
    directoryAt(directory)
    directoryAt(restores, true)
    const folder = join(restores, randomUUID())
    mkdirSync(folder, { mode: 0o700 })
    const target = join(folder, snapshotName)
    let fileIdentity
    try {
      await copyFile(copy.path, target, constants.COPYFILE_EXCL)
      fileIdentity = identity(regularFile(target))
      const restored = await digestFile(target, fileIdentity)
      check(restored.bytes === row.bytes && restored.sha256 === row.sha256, '恢复副本的 SHA-256 摘要不匹配', 409)
      return { path: folder }
    } catch (error) {
      try { removeOwnCopy(folder, target, fileIdentity) }
      catch { /* Preserve an unrecognized file. */ }
      throw error
    }
  }

  function tick({ startup = false, graceMs = pollMs } = {}) {
    const due = read(catalog => {
      if (!catalog) return false
      const plan = readPlan(catalog)
      return Boolean(findRunning(catalog) || (plan.enabled && plan.next_at <= clock()))
    })
    if (!due) return null
    return locked(catalog => {
      const plan = readPlan(catalog)
      const now = clock()
      if (!plan.enabled || plan.next_at > now) return null
      return run(catalog, startup || now - plan.next_at > graceMs ? 'catchup' : 'scheduled')
    }, { automatic: true, create: false })
  }

  const guarded = async (message, task) => {
    try { return await task() }
    catch (error) { throw operationError(error, message) }
  }

  return {
    directory,
    sourceFile,
    stop: () => {
      accepting = false
      return Promise.allSettled(active)
    },
    status: () => guarded('无法读取备份状态', () => read(describe)),
    setPlan: ({ enabled, intervalHours, keep }) => guarded('无法保存备份计划', () => {
      check(typeof enabled === 'boolean' && [1, 6, 24, 168].includes(intervalHours) && Number.isInteger(keep) && keep >= 1 && keep <= 100,
        '计划开关、频率或保留份数无效')
      return locked(catalog => {
        const plan = readPlan(catalog)
        const nextAt = !enabled ? null : !plan.enabled || plan.interval_hours !== intervalHours ? clock() + intervalHours * hour : plan.next_at
        catalog.prepare('UPDATE backup_plan SET enabled=?,interval_hours=?,keep=?,next_at=? WHERE singleton=1')
          .run(Number(enabled), intervalHours, keep, nextAt)
        return { enabled, intervalHours, keep, nextAt: nextAt == null ? null : iso(nextAt) }
      })
    }),
    run: () => guarded('无法执行备份', () => locked(catalog => run(catalog, 'manual'))),
    tick: options => guarded('无法检查或执行到期备份', () => tick(options)),
    verify: id => guarded('无法验证备份', () => {
      check(uuid.test(id), '备份标识无效')
      return locked(async catalog => {
        const row = findEntry(catalog, id)
        await verify(catalog, row)
        return publicRow(row, { status: 'ok', error: null })
      }, { create: false })
    }),
    restore: id => guarded('无法生成独立恢复副本', () => {
      check(uuid.test(id), '备份标识无效')
      return locked(catalog => restore(catalog, id), { create: false })
    }),
    locate: () => guarded('无法定位备份目录', () => {
      sourceFile()
      check(directoryAt(directory), '备份目录尚未创建，请先保存计划或执行备份', 404)
      return directory
    })
  }
}

export function startBackupScheduler(backups, { interval = pollMs, report = error => console.error(error.publicMessage) } = {}) {
  let inFlight = null
  function checkDue(startup = false) {
    if (inFlight) return
    inFlight = backups.tick({ startup, graceMs: interval }).catch(report).finally(() => { inFlight = null })
  }
  const timer = setInterval(checkDue, interval)
  timer.unref()
  checkDue(true)
  return async () => {
    clearInterval(timer)
    await inFlight
  }
}
