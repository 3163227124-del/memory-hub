import { randomUUID } from 'node:crypto'
import { hostname } from 'node:os'
import { check } from './util.js'
import { redact } from './redact.js'
import { deviceName, peerStore, validatePeer } from './peer-store.mjs'
import {
  allowedAddress, exact, fail, isPort, isSecret, listener, localAddress, MAX_PACKET, rpc, secret, uuid,
} from './peer-transport.mjs'
import { applyPacket, baselineOf, digestValue, packet, snapshots } from './peer-bundle.mjs'
import {
  buildTransfer, createStaging, MAX_TRANSFER_BYTES, sliceChunk, TRANSFER_TTL_MS, validateManifest,
} from './peer-transfer.mjs'

const DEFAULT_INVITE_TTL_MS = 10 * 60_000
const DEFAULT_SYNC_INTERVAL_MS = 30_000
const NOTIFY_DEBOUNCE_MS = 300
const MAX_SENT_BASELINES = 4

function encodeInvitation(payload) {
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')
}

function decodeInvitation(raw, loopback, nowMs) {
  check(typeof raw === 'string' && raw.length >= 16 && raw.length <= 8192 && /^[\w-]+$/.test(raw), '邀请码格式无效')
  let parsed
  try {
    const text = Buffer.from(raw, 'base64url').toString('utf8')
    parsed = JSON.parse(text)
  } catch {
    check(false, '邀请码无法解析，请重新复制')
  }
  exact(parsed, ['v', 'h', 'p', 'i', 'k', 'n', 'e'])
  check(parsed.v === 1, '邀请码版本不支持')
  check(allowedAddress(parsed.h, loopback), '邀请码中的网络地址无效')
  check(isPort(parsed.p), '邀请码中的端口无效')
  check(uuid(parsed.i) && isSecret(parsed.k), '邀请码凭据无效')
  check(Number.isSafeInteger(parsed.e) && parsed.e > nowMs, '邀请码已过期，请在旧设备重新生成')
  return {
    host: parsed.h,
    port: parsed.p,
    identity: parsed.i,
    key: parsed.k,
    name: deviceName(parsed.n),
    expiresAt: parsed.e,
  }
}

export function createPeers({
  db,
  service,
  stateFile,
  host,
  port = 0,
  loopback = false,
  syncIntervalMs = DEFAULT_SYNC_INTERVAL_MS,
  inviteTtlMs = DEFAULT_INVITE_TTL_MS,
  clock = Date.now,
  name,
} = {}) {
  const store = peerStore(db, { stateFile, loopback })
  const localSnapshots = snapshots(db, service)
  const localName = name ? deviceName(name) : deviceName(hostname() || 'memory-hub-device')

  let activeInvite = null
  let server = null
  let listeningHost = null
  let listeningPort = null
  let activation = null
  let syncTimer = null
  let notifyTimer = null
  let syncInFlight = null
  let stopped = false
  let revision = 1

  let lastError = store.error
  let peerOnline = false
  let peerLastSyncAt = null
  let peerLastError = null
  const sentBaselines = new Map()
  let lastAcceptedRemoteDigest = null
  let peerEpoch = 0
  const pushStaging = createStaging(store.filename, 'in', { clock })
  const pullStaging = createStaging(store.filename, 'pull', { clock })
  let outboundPull = null

  const iso = ms => (ms == null ? null : new Date(ms).toISOString())
  const isInviterWaiting = p => Boolean(p && p.phase === 'waiting' && p.role === 'inviter')

  function clearPeerMemory() {
    peerEpoch++
    lastAcceptedRemoteDigest = null
    sentBaselines.clear()
    outboundPull = null
    pushStaging.clear()
    pullStaging.clear()
    peerOnline = false
    peerLastSyncAt = null
    peerLastError = null
  }

  function pruneExpired() {
    const nowMs = clock()
    if (activeInvite && activeInvite.expiresAt <= nowMs) activeInvite = null
    const p = store.value.peer
    if (p && p.phase === 'waiting' && p.expiresAt <= nowMs) {
      store.value.peer = null
      store.value.enabled = false
      clearPeerMemory()
      try { store.save(store.value) } catch { /* surface on next explicit action */ }
      if (!activeInvite) void closeNetwork()
    }
  }

  function rememberBaseline(snapshot) {
    sentBaselines.set(snapshot.digest, baselineOf(snapshot))
    while (sentBaselines.size > MAX_SENT_BASELINES) {
      const oldest = sentBaselines.keys().next().value
      sentBaselines.delete(oldest)
    }
  }

  function credential(identity) {
    pruneExpired()
    if (activeInvite && identity === activeInvite.id) return activeInvite.key
    const p = store.value.peer
    if (p && identity === p.id) return p.key
    return null
  }

  function promoteApprovedIfWaiting() {
    const p = store.value.peer
    if (p && p.phase === 'waiting') {
      p.phase = 'approved'
      p.expiresAt = null
      store.save(store.value)
      revision++
      ensureSyncLoop()
    }
  }

  function dispatch(route, body, identity, remoteAddr) {
    pruneExpired()
    if (route === 'join') {
      if (!activeInvite || identity !== activeInvite.id) fail(401)
      if (store.value.peer) {
        activeInvite = null
        fail(409)
      }
      exact(body, ['id', 'name', 'key', 'host', 'port'])
      if (!uuid(body.id) || body.id === store.value.id || !isSecret(body.key) || !allowedAddress(body.host, loopback) || !isPort(body.port)) {
        fail(400)
      }
      if (loopback && remoteAddr !== body.host) fail(400)
      const incomingName = deviceName(body.name)
      // Consume the single-use invitation immediately on valid join.
      activeInvite = null
      store.value.peer = validatePeer({
        id: body.id,
        name: incomingName,
        key: body.key,
        host: body.host,
        port: body.port,
        phase: 'waiting',
        expiresAt: clock() + inviteTtlMs,
        role: 'inviter',
      }, loopback)
      store.value.enabled = true
      store.value.host = listeningHost
      store.value.port = listeningPort
      clearPeerMemory()
      store.save(store.value)
      revision++
      return { id: store.value.id, name: localName }
    }

    const p = store.value.peer
    if (!p || identity !== p.id) fail(401)

    if (route === 'revoke') {
      exact(body, [])
      store.value.peer = null
      store.value.enabled = false
      activeInvite = null
      clearPeerMemory()
      lastError = null
      store.save(store.value)
      revision++
      setImmediate(() => { if (!activeInvite) void closeNetwork() })
      return { ok: true }
    }

    if (route === 'state') {
      exact(body, ['digest', 'stateKey', 'approved'])
      if (!digestValue(body.digest) || !digestValue(body.stateKey) || typeof body.approved !== 'boolean') fail(400)
      // Only a persisted guest waiting record may be promoted by the inviter.
      if (p.phase === 'waiting') {
        if (!body.approved || p.role !== 'guest') fail(403)
        promoteApprovedIfWaiting()
      }
      const snap = localSnapshots.get()
      peerOnline = true
      peerLastError = null
      if (body.stateKey === snap.stateKey) {
        outboundPull = null
        pushStaging.clear()
        peerLastSyncAt = iso(clock())
      }
      return {
        digest: snap.digest,
        stateKey: snap.stateKey,
        approved: p.phase === 'approved',
        acceptedDigest: lastAcceptedRemoteDigest,
        chunked: true,
      }
    }

    if (p.phase !== 'approved') fail(403)

    if (route === 'pull') {
      exact(body, Object.hasOwn(body, 'chunked') ? ['base', 'chunked'] : ['base'])
      if (body.base !== null && !digestValue(body.base)) fail(400)
      if (Object.hasOwn(body, 'chunked') && body.chunked !== true) fail(400)
      const snap = localSnapshots.get()
      const baseline = body.base ? sentBaselines.get(body.base) : null
      const acceptChunked = body.chunked === true
      const pkt = packet(snap, baseline, { maxBytes: acceptChunked ? MAX_TRANSFER_BYTES : MAX_PACKET })
      const bytes = Buffer.from(JSON.stringify(pkt), 'utf8')
      peerOnline = true
      peerLastError = null
      if (body.base === snap.digest) peerLastSyncAt = iso(clock())
      if (bytes.length <= MAX_PACKET) {
        rememberBaseline(snap)
        return pkt
      }
      if (!acceptChunked) fail(413)
      const transfer = buildTransfer(pkt, bytes)
      outboundPull = { ...transfer, snapshot: snap, expiresAt: clock() + TRANSFER_TTL_MS }
      return { chunked: true, ...transfer.manifest }
    }

    if (route === 'pull_chunk') {
      exact(body, ['transferId', 'offset', 'length'])
      if (!digestValue(body.transferId)) fail(400)
      if (!outboundPull || outboundPull.expiresAt <= clock() || outboundPull.manifest.transferId !== body.transferId) {
        outboundPull = null
        fail(409)
      }
      const chunk = sliceChunk(outboundPull.bytes, body.offset, body.length, outboundPull.manifest.transferId)
      outboundPull.expiresAt = clock() + TRANSFER_TTL_MS
      peerOnline = true
      peerLastError = null
      if (body.offset + chunk.length === outboundPull.bytes.length) rememberBaseline(outboundPull.snapshot)
      return chunk
    }

    if (route === 'push_begin') {
      const manifest = validateManifest(body)
      if (manifest.digest === lastAcceptedRemoteDigest) {
        pushStaging.clear()
        const after = localSnapshots.get()
        peerOnline = true
        peerLastError = null
        return { status: 'done', digest: after.digest, stateKey: after.stateKey }
      }
      if (manifest.base !== null && manifest.base !== lastAcceptedRemoteDigest) fail(409)
      const offset = pushStaging.begin(manifest)
      peerOnline = true
      peerLastError = null
      return { status: 'ok', offset }
    }

    if (route === 'push_chunk') {
      exact(body, ['transferId', 'offset', 'length', 'sha256', 'data'])
      if (!digestValue(body.transferId) || !digestValue(body.sha256)) fail(400)
      const offset = pushStaging.append(body)
      peerOnline = true
      peerLastError = null
      return { offset }
    }

    if (route === 'push_commit') {
      exact(body, ['transferId', 'payloadHash'])
      if (!digestValue(body.transferId) || !digestValue(body.payloadHash)) fail(400)
      const { meta, parsed } = pushStaging.readVerified(body.transferId, body.payloadHash)
      if (parsed?.digest !== meta.digest || parsed?.base !== meta.base) {
        pushStaging.clear()
        fail(400)
      }
      const before = localSnapshots.get().stateKey
      let nextRemote
      try {
        nextRemote = applyPacket(service, parsed, lastAcceptedRemoteDigest)
      } catch (err) {
        pushStaging.clear()
        throw err
      }
      pushStaging.clear()
      lastAcceptedRemoteDigest = nextRemote
      const after = localSnapshots.get()
      peerOnline = true
      peerLastError = null
      peerLastSyncAt = iso(clock())
      if (after.stateKey !== before) revision++
      return { digest: after.digest, stateKey: after.stateKey }
    }

    if (route === 'push') {
      const before = localSnapshots.get().stateKey
      const nextRemote = applyPacket(service, body, lastAcceptedRemoteDigest)
      lastAcceptedRemoteDigest = nextRemote
      const after = localSnapshots.get()
      peerOnline = true
      peerLastError = null
      peerLastSyncAt = iso(clock())
      if (after.stateKey !== before) revision++
      return { digest: after.digest, stateKey: after.stateKey }
    }

    fail(400)
  }

  async function ensureListener(bindHost, bindPort) {
    if (server && listeningHost === bindHost) return { host: listeningHost, port: listeningPort }
    await closeNetwork()
    const srv = listener({ credential, dispatch, loopback })
    const actualPort = await srv.listen(bindHost, bindPort)
    server = srv
    listeningHost = bindHost
    listeningPort = actualPort
    activation = { host: bindHost, controller: new AbortController() }
    return { host: bindHost, port: actualPort }
  }

  function clearTimers() {
    if (syncTimer) { clearInterval(syncTimer); syncTimer = null }
    if (notifyTimer) { clearTimeout(notifyTimer); notifyTimer = null }
  }

  async function closeNetwork() {
    clearTimers()
    if (activation) { activation.controller.abort(); activation = null }
    if (server) {
      const closing = server
      server = null
      listeningHost = null
      listeningPort = null
      await closing.close()
    }
  }

  function ensureSyncLoop() {
    if (stopped || !store.value.enabled || store.value.peer?.phase !== 'approved') return
    if (!syncTimer) {
      syncTimer = setInterval(() => {
        if (!stopped && store.value.enabled && store.value.peer?.phase === 'approved') {
          void syncOnce().catch(() => {})
        }
      }, syncIntervalMs)
      syncTimer.unref?.()
    }
  }

  function makeActivation(destHost) {
    const controller = new AbortController()
    const bindHost = localAddress({ host: listeningHost || host, loopback, destination: destHost })
    return { host: bindHost, signal: controller.signal, controller }
  }

  async function pullChunked(target, act, isCurrent, manifest) {
    const { chunked: _tag, ...raw } = manifest
    const clean = validateManifest(raw)
    if (clean.digest === lastAcceptedRemoteDigest) {
      pullStaging.clear()
      return true
    }
    let offset = pullStaging.begin(clean)
    while (offset < clean.totalBytes) {
      if (!isCurrent()) return false
      const length = Math.min(clean.chunkSize, clean.totalBytes - offset)
      const reply = await rpc(target, 'pull_chunk', { transferId: clean.transferId, offset, length }, act)
      if (!isCurrent()) return false
      exact(reply, ['transferId', 'offset', 'length', 'sha256', 'data'])
      if (!digestValue(reply.sha256) || reply.transferId !== clean.transferId || reply.offset !== offset || reply.length !== length) fail(400)
      offset = pullStaging.append(reply)
    }
    const { meta, parsed } = pullStaging.readVerified(clean.transferId, clean.payloadHash)
    if (parsed?.digest !== meta.digest || parsed?.base !== meta.base) {
      pullStaging.clear()
      fail(400)
    }
    let nextDigest
    try {
      nextDigest = applyPacket(service, parsed, lastAcceptedRemoteDigest)
    } catch (err) {
      pullStaging.clear()
      throw err
    }
    if (!isCurrent()) return false
    pullStaging.clear()
    lastAcceptedRemoteDigest = nextDigest
    return true
  }

  async function pullAndApply(target, act, isCurrent, { remoteChunked = false } = {}) {
    const pullArgs = base => (remoteChunked ? { base, chunked: true } : { base })
    let incoming
    try {
      incoming = await rpc(target, 'pull', pullArgs(lastAcceptedRemoteDigest), act)
    } catch (err) {
      if (!isCurrent()) return false
      if (err?.statusCode === 409) incoming = await rpc(target, 'pull', pullArgs(null), act)
      else throw err
    }
    if (!isCurrent()) return false
    if (incoming?.chunked === true) {
      if (!remoteChunked) fail(400)
      try {
        return await pullChunked(target, act, isCurrent, incoming)
      } catch (err) {
        if (!isCurrent()) return false
        if (err?.statusCode === 409) {
          incoming = await rpc(target, 'pull', pullArgs(lastAcceptedRemoteDigest), act)
          if (!isCurrent()) return false
          if (incoming?.chunked === true) return pullChunked(target, act, isCurrent, incoming)
          pullStaging.clear()
          const nextDigest = applyPacket(service, incoming, lastAcceptedRemoteDigest)
          if (!isCurrent()) return false
          lastAcceptedRemoteDigest = nextDigest
          return true
        }
        throw err
      }
    }
    pullStaging.clear()
    try {
      const nextDigest = applyPacket(service, incoming, lastAcceptedRemoteDigest)
      if (!isCurrent()) return false
      lastAcceptedRemoteDigest = nextDigest
    } catch (err) {
      if (!isCurrent()) return false
      if (err?.statusCode === 409) {
        incoming = await rpc(target, 'pull', pullArgs(null), act)
        if (!isCurrent()) return false
        if (incoming?.chunked === true) return pullChunked(target, act, isCurrent, incoming)
        const nextDigest = applyPacket(service, incoming, null)
        if (!isCurrent()) return false
        lastAcceptedRemoteDigest = nextDigest
      } else throw err
    }
    return true
  }

  async function pushChunked(target, act, isCurrent, pkt, bytes) {
    const { manifest } = buildTransfer(pkt, bytes)
    const beginReply = await rpc(target, 'push_begin', manifest, act)
    if (!isCurrent()) return null
    if (beginReply?.status === 'done') return beginReply
    if (beginReply?.status !== 'ok' || !Number.isSafeInteger(beginReply.offset) ||
        beginReply.offset < 0 || beginReply.offset > manifest.totalBytes) fail(500)
    let offset = beginReply.offset
    while (offset < manifest.totalBytes) {
      if (!isCurrent()) return null
      const length = Math.min(manifest.chunkSize, manifest.totalBytes - offset)
      const chunk = sliceChunk(bytes, offset, length, manifest.transferId)
      const reply = await rpc(target, 'push_chunk', chunk, act)
      if (!isCurrent()) return null
      if (!Number.isSafeInteger(reply?.offset) || reply.offset !== offset + length) fail(500)
      offset = reply.offset
    }
    const commitReply = await rpc(target, 'push_commit', { transferId: manifest.transferId, payloadHash: manifest.payloadHash }, act)
    if (!isCurrent()) return null
    return commitReply
  }

  async function sendPacket(target, act, isCurrent, snap, base, remoteChunked) {
    const pkt = packet(snap, base, { maxBytes: remoteChunked ? MAX_TRANSFER_BYTES : MAX_PACKET })
    const bytes = Buffer.from(JSON.stringify(pkt), 'utf8')
    if (bytes.length <= MAX_PACKET) return rpc(target, 'push', pkt, act)
    if (!remoteChunked) fail(413)
    return pushChunked(target, act, isCurrent, pkt, bytes)
  }

  async function syncOnce({ rerunIfBusy = false } = {}) {
    pruneExpired()
    const p = store.value.peer
    if (!p || p.phase !== 'approved' || !store.value.enabled) return
    if (syncInFlight) {
      if (!rerunIfBusy) return syncInFlight
      await syncInFlight.catch(() => {})
      if (stopped || !store.value.enabled || store.value.peer?.id !== p.id || store.value.peer?.phase !== 'approved') return
      return syncOnce({ rerunIfBusy: false })
    }
    const epoch = peerEpoch
    const peerId = p.id
    const isCurrent = () => !stopped && peerEpoch === epoch && store.value.enabled &&
      store.value.peer?.id === peerId && store.value.peer?.phase === 'approved'
    const task = (async () => {
      const act = makeActivation(p.host)
      const target = { host: p.host, port: p.port, identity: store.value.id, key: p.key }
      try {
        // 1. Exchange tiny digests first. Zero sync_snapshots rows when idle.
        let localSnap = localSnapshots.get()
        const stateReply = await rpc(target, 'state', { digest: localSnap.digest, stateKey: localSnap.stateKey, approved: true }, act)
        if (!isCurrent()) return
        if (!digestValue(stateReply?.digest) || !digestValue(stateReply?.stateKey)) fail(500)
        const remoteAccepted = digestValue(stateReply.acceptedDigest) ? stateReply.acceptedDigest : null
        const remoteChunked = stateReply.chunked === true
        peerOnline = true
        peerLastError = null

        if (stateReply.stateKey === localSnap.stateKey) {
          pullStaging.clear()
          peerLastSyncAt = iso(clock())
          lastError = null
          return
        }

        // Skip redundant pull/push RPCs if neither peer changed since the last completed exchange.
        if (lastAcceptedRemoteDigest && remoteAccepted &&
            stateReply.digest === lastAcceptedRemoteDigest && localSnap.digest === remoteAccepted) {
          lastError = null
          return
        }

        // 2. Pull remote changes (incremental when baseline matches, fallback to full once on 409).
        const beforePull = localSnap.stateKey
        if (!await pullAndApply(target, act, isCurrent, { remoteChunked })) return
        localSnap = localSnapshots.get()
        if (localSnap.stateKey !== beforePull) revision++

        // 3. Push local changes back if local state still diverges from remote stateKey.
        let converged = localSnap.stateKey === stateReply.stateKey
        if (converged) pushStaging.clear()
        if (!converged) {
          const base = (remoteAccepted && sentBaselines.get(remoteAccepted)) || null
          const confirmRemote = async () => {
            const reply = await rpc(target, 'state', { digest: localSnap.digest, stateKey: localSnap.stateKey, approved: true }, act)
            if (!isCurrent() || !digestValue(reply?.digest) || !digestValue(reply?.stateKey)) return null
            const accepted = digestValue(reply.acceptedDigest) ? reply.acceptedDigest : null
            return reply.stateKey === localSnap.stateKey || accepted === localSnap.digest ? reply : null
          }
          let pushReply
          let nextBase = base
          while (true) {
            try {
              pushReply = await sendPacket(target, act, isCurrent, localSnap, nextBase, remoteChunked)
              break
            } catch (err) {
              if (!isCurrent()) return
              if (err?.statusCode !== 409) throw err
              pushReply = await confirmRemote()
              if (!isCurrent()) return
              if (pushReply) break
              if (!nextBase) throw err
              nextBase = null
            }
          }
          if (!isCurrent()) return
          rememberBaseline(localSnap)
          if (digestValue(pushReply?.stateKey) && pushReply.stateKey === localSnap.stateKey) {
            converged = true
          } else if (digestValue(pushReply?.stateKey)) {
            // If the remote side produced a merged snapshot (e.g. concurrent conflict), pull once to converge immediately.
            const beforeConverge = localSnap.stateKey
            if (!await pullAndApply(target, act, isCurrent, { remoteChunked })) return
            localSnap = localSnapshots.get()
            if (localSnap.stateKey !== beforeConverge) revision++
            converged = localSnap.stateKey === pushReply.stateKey
          }
        }
        if (converged) peerLastSyncAt = iso(clock())
        lastError = null
      } catch (err) {
        if (!isCurrent()) return
        if (err?.statusCode === 401) {
          peerOnline = false
          peerLastError = '对方已撤销配对或凭据失效，请重新配对'
        } else {
          peerOnline = false
          peerLastError = redact(err?.publicMessage || '无法连接到配对设备')
        }
        lastError = peerLastError
      } finally {
        act.controller.abort()
      }
    })()
    const tracked = task.finally(() => { if (syncInFlight === tracked) syncInFlight = null })
    syncInFlight = tracked
    return tracked
  }

  function status() {
    pruneExpired()
    const p = store.value.peer
    return {
      enabled: Boolean(store.value.enabled || activeInvite || server),
      syncIntervalMs,
      notifyDebounceMs: NOTIFY_DEBOUNCE_MS,
      deviceName: localName,
      peers: p && p.phase === 'approved'
        ? [{ id: p.id, name: p.name, online: peerOnline, lastSyncAt: peerLastSyncAt, lastError: peerLastError }]
        : [],
      pending: isInviterWaiting(p) ? [{ id: p.id, name: p.name }] : [],
      request: p?.phase === 'waiting' && p.role === 'guest' ? { id:p.id, name:p.name } : null,
      lastError,
      revision,
    }
  }

  async function run({ action, id, invitation } = {}) {
    pruneExpired()
    check(['invite', 'join', 'approve', 'reject', 'revoke', 'disable', 'sync'].includes(action), '不支持的设备操作')

    if (action === 'invite') {
      const existing = store.value.peer
      check(!existing, existing?.phase === 'approved'
        ? '当前已配对设备，请先撤销现有配对再生成新邀请'
        : '当前有待处理的配对请求，请先批准、拒绝或撤销后再生成新邀请', 409)
      const bindHost = localAddress({ host, loopback })
      const bindPort = store.value.port && isPort(store.value.port) ? store.value.port : port
      const bound = await ensureListener(bindHost, bindPort)
      const inviteId = randomUUID()
      const inviteKey = secret()
      const expiresAt = clock() + inviteTtlMs
      activeInvite = { id: inviteId, key: inviteKey, expiresAt }
      lastError = null
      const code = encodeInvitation({ v: 1, h: bound.host, p: bound.port, i: inviteId, k: inviteKey, n: localName, e: expiresAt })
      return { invitation: code, expiresAt: iso(expiresAt) }
    }

    if (action === 'join') {
      const existing = store.value.peer
      check(!existing, existing?.phase === 'approved'
        ? '当前已配对设备，请先撤销现有配对再加入新设备'
        : '当前有待处理的配对请求，请先拒绝或撤销后再加入新设备', 409)
      const info = decodeInvitation(invitation, loopback, clock())
      const bindHost = localAddress({ host, loopback, destination: info.host })
      const hadServer = Boolean(server)
      const bound = await ensureListener(bindHost, port)
      const pairKey = secret()
      const act = makeActivation(info.host)
      try {
        const reply = await rpc(
          { host: info.host, port: info.port, identity: info.identity, key: info.key },
          'join',
          { id: store.value.id, name: localName, key: pairKey, host: bound.host, port: bound.port },
          act,
        )
        check(uuid(reply?.id), '对方返回的设备信息无效', 502)
        const remoteName = deviceName(reply.name)
        check(!store.value.peer, '当前已有其他配对请求，请先处理后重试', 409)
        activeInvite = null
        clearPeerMemory()
        store.value.peer = validatePeer({
          id: reply.id,
          name: remoteName,
          key: pairKey,
          host: info.host,
          port: info.port,
          phase: 'waiting',
          expiresAt: clock() + inviteTtlMs,
          role: 'guest',
        }, loopback)
        store.value.enabled = true
        store.value.host = bound.host
        store.value.port = bound.port
        lastError = null
        store.save(store.value)
        revision++
        return {}
      } catch (err) {
        if (!hadServer && !store.value.enabled) await closeNetwork()
        throw err
      } finally {
        act.controller.abort()
      }
    }

    if (action === 'approve') {
      const p = store.value.peer
      check(p && p.id === id && isInviterWaiting(p), '没有匹配的待批准设备', 404)
      p.phase = 'approved'
      p.expiresAt = null
      store.value.enabled = true
      store.save(store.value)
      lastError = null
      peerLastError = null
      if (!server && store.value.host && store.value.port) {
        await ensureListener(store.value.host, store.value.port)
      }
      ensureSyncLoop()
      await syncOnce()
      return {}
    }

    if (action === 'reject') {
      const p = store.value.peer
      check(p && p.id === id && p.phase === 'waiting', '没有匹配的待批准设备', 404)
      store.value.peer = null
      store.value.enabled = false
      clearPeerMemory()
      lastError = null
      store.save(store.value)
      if (!activeInvite) await closeNetwork()
      return {}
    }

    if (action === 'revoke') {
      const p = store.value.peer
      check(p && p.id === id, '未找到对应的配对设备', 404)
      clearTimers()
      if (syncInFlight) await syncInFlight.catch(() => {})
      const act = makeActivation(p.host)
      try {
        await rpc({ host: p.host, port: p.port, identity: store.value.id, key: p.key }, 'revoke', {}, act)
      } catch { /* remote may be offline; revoke locally anyway */ }
      finally { act.controller.abort() }
      if (store.value.peer?.id === id) {
        store.value.peer = null
        store.value.enabled = false
        activeInvite = null
        clearPeerMemory()
        lastError = null
        store.save(store.value)
        revision++
      }
      await closeNetwork()
      return {}
    }

    if (action === 'disable') {
      activeInvite = null
      store.value.enabled = false
      peerOnline = false
      lastError = null
      store.save(store.value)
      await closeNetwork()
      return {}
    }

    if (action === 'sync') {
      const p = store.value.peer
      check(p && p.phase === 'approved', '请先完成设备配对并等待批准', 409)
      if (!store.value.enabled) {
        store.value.enabled = true
        store.save(store.value)
      }
      if (!server) {
        const bindHost = store.value.host || localAddress({ host, loopback, destination: p.host })
        const bindPort = store.value.port && isPort(store.value.port) ? store.value.port : port
        const bound = await ensureListener(bindHost, bindPort)
        store.value.host = bound.host
        store.value.port = bound.port
        store.save(store.value)
      }
      ensureSyncLoop()
      await syncOnce({ rerunIfBusy: true })
      return {}
    }
  }

  function notify() {
    if (stopped || !store.value.enabled || store.value.peer?.phase !== 'approved') return
    if (notifyTimer) return
    notifyTimer = setTimeout(() => {
      notifyTimer = null
      if (!stopped && store.value.enabled && store.value.peer?.phase === 'approved') {
        void syncOnce().catch(() => {})
      }
    }, NOTIFY_DEBOUNCE_MS)
    notifyTimer.unref?.()
  }

  async function start() {
    stopped = false
    pruneExpired()
    if (!store.value.enabled) return
    const p = store.value.peer
    if (!p || !store.value.host || !store.value.port) return
    try {
      await ensureListener(store.value.host, store.value.port)
      if (p.phase === 'approved') {
        ensureSyncLoop()
        void syncOnce().catch(() => {})
      }
    } catch (err) {
      lastError = redact(err?.publicMessage || '无法启动局域网配对监听，请检查端口或网络')
    }
  }

  async function stop() {
    stopped = true
    activeInvite = null
    outboundPull = null
    clearTimers()
    if (syncInFlight) await syncInFlight.catch(() => {})
    await closeNetwork()
  }

  return { status, run, notify, start, stop }
}
