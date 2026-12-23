import { randomUUID } from 'node:crypto'
import { chmodSync, closeSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir, hostname, platform } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { hash, check } from './util.js'
import { allowedAddress, exact, isPort, isSecret, uuid } from './peer-transport.mjs'
import { redact } from './redact.js'

const peerFields = ['id','name','key','host','port','phase','expiresAt','role']
const legacyPeerFields = ['id','name','key','host','port','phase','expiresAt']
const roles = ['inviter','guest']

export function deviceName(value) {
  check(typeof value === 'string' && value.trim() && value.length <= 128 && !/[\x00-\x1f\x7f]/.test(value), '设备名称无效')
  return redact(value.trim())
}

export function validatePeer(peer, loopback, { allowLegacyApproved = false } = {}) {
  const hasRole = peer && typeof peer === 'object' && !Array.isArray(peer) && Object.hasOwn(peer, 'role')
  if (hasRole) {
    exact(peer, peerFields)
  } else {
    exact(peer, legacyPeerFields)
    check(allowLegacyApproved && peer.phase === 'approved', '检测到旧版待批准配对记录，请重新配对')
    peer.role = null
  }
  check(uuid(peer.id) && isSecret(peer.key) && allowedAddress(peer.host, loopback) && isPort(peer.port) &&
    ['waiting','approved'].includes(peer.phase) &&
    (peer.phase === 'approved'
      ? peer.expiresAt === null && (peer.role === null || roles.includes(peer.role))
      : Number.isSafeInteger(peer.expiresAt) && roles.includes(peer.role)), '设备记录无效')
  peer.name = deviceName(peer.name)
  return peer
}

// The credential store is per local database path and OS user. SQLite backup
// and Sync Bundle v1 never contain this file. In-memory databases are ephemeral
// unless a dedicated stateFile is explicitly supplied by the caller.
export function peerStore(db, {stateFile, loopback}) {
  const location = db.location()
  const filename = stateFile === undefined ? (location && join(homedir(), '.memory-hub', 'peers', hash(resolve(location)) + '.json')) : stateFile
  const owner = hash(JSON.stringify([platform(), hostname(), homedir(), location, filename && resolve(filename), loopback]))
  const initial = () => ({version:1, owner, id:randomUUID(), enabled:false, host:null, port:null, peer:null})
  function load() {
    if (!filename) return {value:initial(), error:null}
    const stat = lstatSync(filename, {throwIfNoEntry:false})
    if (!stat) return {value:initial(), error:null}
    check(stat.isFile() && stat.nlink===1 && stat.size<=8192 && (platform()==='win32' || (stat.mode & 0o077)===0), '局域网凭据文件无法安全读取')
    const value = JSON.parse(readFileSync(filename, 'utf8'))
    // Copied configuration must never activate the listener on a different host.
    if (value.owner !== owner) return {value:initial(), error:null}
    exact(value, ['version','owner','id','enabled','host','port','peer'])
    check(value.version===1 && uuid(value.id) && typeof value.enabled==='boolean' &&
      (value.host===null || allowedAddress(value.host,loopback)) && (value.port===null || isPort(value.port)), '局域网配置无效')
    if (value.peer) {
      const legacyWaiting = typeof value.peer === 'object' && !Array.isArray(value.peer) &&
        !Object.hasOwn(value.peer, 'role') && value.peer.phase === 'waiting'
      if (legacyWaiting) {
        exact(value.peer, legacyPeerFields)
        // Ambiguous legacy waiting records cannot distinguish inviter vs guest; clear safely.
        const cleared = {...value, enabled:false, peer:null}
        try { save(cleared) } catch { /* keep cleared in memory; surface error below */ }
        return {value:cleared, error:'检测到旧版待批准配对记录（缺少角色信息），已安全清除，请重新配对'}
      }
      validatePeer(value.peer, loopback, {allowLegacyApproved:true})
    }
    check(!value.enabled || (value.peer && value.host && value.port), '局域网配置无效')
    return {value, error:null}
  }
  function save(value) {
    if (!filename) return
    const directory = dirname(resolve(filename))
    const temp = join(directory, '.peer-' + randomUUID() + '.tmp')
    let fd
    try {
      mkdirSync(directory, {recursive:true, mode:0o700})
      const info = lstatSync(directory)
      check(info.isDirectory() && !info.isSymbolicLink(), '局域网凭据目录无效')
      fd = openSync(temp, 'wx', 0o600)
      writeFileSync(fd, JSON.stringify(value))
      fsyncSync(fd)
      closeSync(fd)
      fd = undefined
      renameSync(temp, filename)
      if (platform()!=='win32') chmodSync(filename, 0o600)
    } catch {
      check(false, '无法安全保存本机配对凭据', 500)
    } finally {
      if (fd!==undefined) closeSync(fd)
      try { unlinkSync(temp) } catch (error) { if (error.code!=='ENOENT') throw error }
    }
  }
  try {
    const loaded = load()
    return {value:loaded.value, save, error:loaded.error, filename}
  }
  catch { return {value:initial(), save, error:'局域网凭据无法读取，请重新配对'} }
}
