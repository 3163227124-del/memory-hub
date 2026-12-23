import { randomUUID } from 'node:crypto'
import {
  chmodSync, closeSync, fsyncSync, ftruncateSync, lstatSync, mkdirSync, openSync,
  readFileSync, renameSync, unlinkSync, writeFileSync, writeSync,
} from 'node:fs'
import { platform } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { check, hash } from './util.js'
import { digestValue, LOCAL_LIMIT } from './peer-bundle.mjs'
import { exact, fail, MAX_PACKET } from './peer-transport.mjs'

export const MAX_TRANSFER_BYTES = LOCAL_LIMIT
export const CHUNK_BYTES = 512 * 1024
export const TRANSFER_TTL_MS = 30 * 60_000
const META_LIMIT = 4096

const manifestKeys = ['transferId', 'base', 'digest', 'totalBytes', 'chunkSize', 'payloadHash']
const sameManifest = (a, b) => Boolean(a && b && manifestKeys.every(k => a[k] === b[k]))

export function decodeChunk(data, expectedLen, expectedHash) {
  check(typeof data === 'string' && data.length > 0 && data.length <= Math.ceil(CHUNK_BYTES * 4 / 3) + 4 && /^[\w-]+$/.test(data), '同步分块编码无效')
  const bytes = Buffer.from(data, 'base64url')
  check(bytes.toString('base64url') === data && bytes.length === expectedLen && hash(bytes) === expectedHash, '同步分块校验失败')
  return bytes
}

export function validateManifest(value) {
  exact(value, manifestKeys)
  check(digestValue(value.transferId) && (value.base === null || digestValue(value.base)) &&
    digestValue(value.digest) && digestValue(value.payloadHash), '同步分块清单摘要无效')
  check(Number.isSafeInteger(value.totalBytes) && value.totalBytes > MAX_PACKET, '同步分块总大小无效')
  if (value.totalBytes > MAX_TRANSFER_BYTES) fail(413)
  check(Number.isSafeInteger(value.chunkSize) && value.chunkSize >= 1024 && value.chunkSize <= CHUNK_BYTES, '同步分块尺寸无效')
  return value
}

export function buildTransfer(pkt, bytes = Buffer.from(JSON.stringify(pkt), 'utf8'), chunkSize = CHUNK_BYTES) {
  if (bytes.length > MAX_TRANSFER_BYTES) fail(413)
  const payloadHash = hash(bytes)
  const transferId = hash(JSON.stringify([pkt.base, pkt.digest, bytes.length, chunkSize, payloadHash]))
  const manifest = {
    transferId,
    base: pkt.base,
    digest: pkt.digest,
    totalBytes: bytes.length,
    chunkSize,
    payloadHash,
  }
  return { manifest, bytes }
}

export function sliceChunk(bytes, offset, length, transferId) {
  check(Number.isSafeInteger(offset) && offset >= 0 && offset < bytes.length, '同步分块偏移无效')
  check(Number.isSafeInteger(length) && length >= 1 && length <= CHUNK_BYTES && offset + length <= bytes.length, '同步分块长度无效')
  const chunk = bytes.subarray(offset, offset + length)
  return { transferId, offset, length: chunk.length, sha256: hash(chunk), data: chunk.toString('base64url') }
}

function safeUnlink(path) {
  try { unlinkSync(path) } catch (err) { if (err?.code !== 'ENOENT') throw err }
}

function safeStat(path, maxBytes) {
  const stat = lstatSync(path, { throwIfNoEntry: false })
  if (!stat) return null
  check(stat.isFile() && !stat.isSymbolicLink() && stat.nlink === 1 && stat.size <= maxBytes &&
    (platform() === 'win32' || (stat.mode & 0o077) === 0), '同步暂存文件无法安全读取')
  return stat
}

function atomicWriteJson(file, value) {
  const directory = dirname(resolve(file))
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  const dirStat = lstatSync(directory)
  check(dirStat.isDirectory() && !dirStat.isSymbolicLink(), '同步暂存目录无效')
  const temp = join(directory, `.xfer-${randomUUID()}.tmp`)
  let fd
  try {
    fd = openSync(temp, 'wx', 0o600)
    writeFileSync(fd, JSON.stringify(value))
    fsyncSync(fd)
    closeSync(fd)
    fd = undefined
    renameSync(temp, file)
    if (platform() !== 'win32') chmodSync(file, 0o600)
  } catch {
    check(false, '无法安全保存同步暂存状态', 500)
  } finally {
    if (fd !== undefined) closeSync(fd)
    safeUnlink(temp)
  }
}

// Single bounded staging slot per direction (in-disk next to stateFile, or memory when ephemeral).
export function createStaging(stateFile, slot, { clock = Date.now, ttlMs = TRANSFER_TTL_MS } = {}) {
  const metaFile = stateFile ? `${stateFile}.xfer-${slot}.json` : null
  const binFile = stateFile ? `${stateFile}.xfer-${slot}.bin` : null
  let memMeta = null
  let memBuf = null

  function clear() {
    memMeta = null
    memBuf = null
    if (metaFile) safeUnlink(metaFile)
    if (binFile) safeUnlink(binFile)
  }

  function loadMeta() {
    if (!metaFile) {
      if (!memMeta) return null
      if (memMeta.expiresAt <= clock()) { clear(); return null }
      return memMeta
    }
    try {
      const mStat = safeStat(metaFile, META_LIMIT)
      if (!mStat) return null
      const parsed = JSON.parse(readFileSync(metaFile, 'utf8'))
      exact(parsed, [...manifestKeys, 'nextOffset', 'expiresAt'])
      validateManifest(Object.fromEntries(manifestKeys.map(k => [k, parsed[k]])))
      check(Number.isSafeInteger(parsed.nextOffset) && parsed.nextOffset >= 0 && parsed.nextOffset <= parsed.totalBytes, '暂存偏移无效')
      check(Number.isSafeInteger(parsed.expiresAt), '暂存过期时间无效')
      if (parsed.expiresAt <= clock()) { clear(); return null }
      const bStat = safeStat(binFile, MAX_TRANSFER_BYTES)
      if (!bStat && parsed.nextOffset > 0) { clear(); return null }
      if (bStat && bStat.size < parsed.nextOffset) { clear(); return null }
      if (bStat && bStat.size > parsed.nextOffset) {
        const fd = openSync(binFile, 'r+')
        try { ftruncateSync(fd, parsed.nextOffset); fsyncSync(fd) } finally { closeSync(fd) }
      }
      return parsed
    } catch {
      clear()
      return null
    }
  }

  function begin(manifest) {
    validateManifest(manifest)
    const existing = loadMeta()
    if (sameManifest(existing, manifest)) return existing.nextOffset
    clear()
    const next = { ...manifest, nextOffset: 0, expiresAt: clock() + ttlMs }
    if (!metaFile) {
      memMeta = next
      memBuf = Buffer.alloc(manifest.totalBytes)
      return 0
    }
    const fd = openSync(binFile, 'wx', 0o600)
    try { fsyncSync(fd) } finally { closeSync(fd) }
    if (platform() !== 'win32') chmodSync(binFile, 0o600)
    atomicWriteJson(metaFile, next)
    return 0
  }

  function append({ transferId, offset, length, sha256, data }) {
    const meta = loadMeta()
    check(meta && meta.transferId === transferId, '同步暂存会话已失效', 409)
    check(Number.isSafeInteger(offset) && offset === meta.nextOffset, '同步分块偏移不连续', 409)
    check(Number.isSafeInteger(length) && length >= 1 && length <= meta.chunkSize && offset + length <= meta.totalBytes, '同步分块尺寸无效')
    const bytes = decodeChunk(data, length, sha256)
    const nextOffset = offset + length
    const updated = { ...meta, nextOffset, expiresAt: clock() + ttlMs }
    if (!metaFile) {
      bytes.copy(memBuf, offset)
      memMeta = updated
      return nextOffset
    }
    const bStat = safeStat(binFile, MAX_TRANSFER_BYTES)
    check(bStat && bStat.size === offset, '同步暂存文件状态异常', 409)
    const fd = openSync(binFile, 'r+')
    try {
      let written = 0
      while (written < bytes.length) {
        written += writeSync(fd, bytes, written, bytes.length - written, offset + written)
      }
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
    atomicWriteJson(metaFile, updated)
    return nextOffset
  }

  function readVerified(transferId, payloadHash) {
    const meta = loadMeta()
    check(meta && meta.transferId === transferId && meta.payloadHash === payloadHash, '同步暂存会话不匹配', 409)
    check(meta.nextOffset === meta.totalBytes, '同步分块尚未传完', 409)
    let bytes
    if (!metaFile) {
      bytes = memBuf.subarray(0, meta.totalBytes)
    } else {
      const bStat = safeStat(binFile, MAX_TRANSFER_BYTES)
      check(bStat && bStat.size === meta.totalBytes, '同步暂存文件不完整', 409)
      bytes = readFileSync(binFile)
    }
    if (bytes.length !== meta.totalBytes || hash(bytes) !== meta.payloadHash) {
      clear()
      check(false, '同步整包校验失败，已清理暂存')
    }
    let parsed
    try { parsed = JSON.parse(bytes.toString('utf8')) } catch {
      clear()
      check(false, '同步整包无法解析，已清理暂存')
    }
    return { meta, parsed }
  }

  return { begin, append, readVerified, clear }
}
