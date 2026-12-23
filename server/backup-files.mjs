import { createHash } from 'node:crypto'
import { constants, lstatSync, mkdirSync, openSync, closeSync, realpathSync, rmdirSync, unlinkSync } from 'node:fs'
import { open } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import { Worker } from 'node:worker_threads'
import { check } from './util.js'

export const snapshotName = 'memory-hub.db'
export const uuid = /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/
export const originQuery = 'SELECT source_id FROM memory_hub_backup_origin WHERE singleton=1'
const sidecars = ['-wal', '-shm', '-journal']

export function backupError(message, statusCode = 500) {
  return Object.assign(new Error(message), { publicMessage: message, statusCode })
}

export function operationError(error, context) {
  if (error.publicMessage) return error
  let reason = ''
  if (error.code === 'ENOSPC' || error.errcode === 13) reason = '磁盘空间不足'
  else if (['EPERM', 'EACCES', 'EROFS'].includes(error.code) || (error.errcode & 255) === 8) reason = '请检查目录写入权限'
  else if (['ENOENT', 'ENOTDIR'].includes(error.code)) reason = '本机文件或目录不存在'
  else if ((error.errcode & 255) === 5) reason = 'SQLite 正忙，请稍后重试'
  else if ([11, 26].includes(error.errcode & 255)) reason = 'SQLite 文件损坏或格式无效'
  return backupError(reason ? `${context}：${reason}` : context)
}

function stat(path) {
  try { return lstatSync(path, { bigint: true }) }
  catch (error) { if (error.code !== 'ENOENT') throw error }
}

export function localFilename(path) {
  check(typeof path === 'string' && isAbsolute(path) && !/^[\\/]{2}|[\x00-\x1f]/.test(path) &&
    (process.platform !== 'win32' || /^[a-z]:\\[^:]+$/i.test(path)), '备份需要本机磁盘上的 SQLite 文件', 409)
  const actual = realpathSync.native(path)
  check(!/^[\\/]{2}/.test(actual) && (process.platform !== 'win32' || /^[a-z]:\\[^:]+$/i.test(actual)),
    '备份需要本机磁盘上的 SQLite 文件', 409)
  regularFile(actual)
  return actual
}

export function directoryAt(path, create = false) {
  if (create) {
    try { mkdirSync(path, { mode: 0o700 }) }
    catch (error) { if (error.code !== 'EEXIST') throw error }
  }
  const info = stat(path)
  if (!info) return false
  check(info.isDirectory() && !info.isSymbolicLink() && realpathSync.native(path) === path, '备份目录被替换或包含链接', 409)
  return true
}

export function regularFile(path, optional = false) {
  const info = stat(path)
  if (!info && optional) return null
  check(info, '备份文件不存在或已移动', 409)
  check(info.isFile() && !info.isSymbolicLink() && info.nlink === 1n, '备份文件类型不安全或包含链接', 409)
  return info
}

export const identity = info => `${info.dev}:${info.ino}:${info.birthtimeNs}`
export const fingerprint = info => `${identity(info)}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`

export function reserveFile(path) {
  closeSync(openSync(path, 'wx', 0o600))
  return identity(regularFile(path))
}

export function checkSidecars(path, allow = false) {
  for (const suffix of sidecars) {
    const info = regularFile(path + suffix, true)
    check(allow || !info, '备份副本旁出现 SQLite 日志，请勿在备份目录中直接使用副本', 409)
  }
}

export function removeOwnCopy(folder, path, expectedIdentity) {
  if (!directoryAt(folder)) return
  const info = regularFile(path, true)
  if (info) {
    check(expectedIdentity && identity(info) === expectedIdentity, '副本文件已被替换', 409)
    checkSidecars(path)
    unlinkSync(path)
  }
  try { rmdirSync(folder) }
  catch (error) { if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(error.code)) throw error }
}

export function sqliteCheck(path, sourceId, fileIdentity, { normalize = false } = {}) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./backup-verify.mjs', import.meta.url), {
      workerData: { path, sourceId, normalize, fileIdentity }, execArgv: []
    })
    worker.once('message', error => error ? reject(backupError(error.detail, error.status)) : resolve())
    worker.once('error', reject)
    worker.once('exit', code => reject(backupError(`SQLite 校验已退出（${code}）`)))
  })
}

export async function digestFile(path, expectedIdentity) {
  checkSidecars(path)
  const before = regularFile(path)
  check(identity(before) === expectedIdentity, '副本文件已被替换', 409)
  const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
  try {
    check(fingerprint(await handle.stat({ bigint: true })) === fingerprint(before), '副本文件已被替换', 409)
    const sha256 = createHash('sha256')
    for await (const chunk of handle.createReadStream({ autoClose: false })) sha256.update(chunk)
    const after = regularFile(path)
    check(fingerprint(before) === fingerprint(after), '读取时副本发生变化', 409)
    return { bytes: Number(after.size), sha256: sha256.digest('hex'), fingerprint: fingerprint(after) }
  } finally { await handle.close() }
}
