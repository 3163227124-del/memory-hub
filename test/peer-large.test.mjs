import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { openDb } from '../server/db.js'
import { createVersioning } from '../server/versioning.mjs'
import { createPeers } from '../server/peers.mjs'
import { packet, snapshots } from '../server/peer-bundle.mjs'
import { fail, listener, MAX_PACKET, rpc, secret } from '../server/peer-transport.mjs'
import {
  buildTransfer, CHUNK_BYTES, createStaging, MAX_TRANSFER_BYTES, sliceChunk, TRANSFER_TTL_MS,
} from '../server/peer-transfer.mjs'

function makeEnv(t) {
  const dir = mkdtempSync(join(tmpdir(), 'mh-peer-large-'))
  const cleanups = []
  t.after(async () => {
    for (const fn of cleanups.reverse()) await fn()
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  })
  function node(label, extra = {}) {
    const dbPath = join(dir, `${label}.db`)
    const stateFile = join(dir, `${label}.peer.json`)
    const db = openDb(dbPath)
    const service = createVersioning(db)
    const peers = createPeers({ db, service, stateFile, loopback: true, name: label, syncIntervalMs: 60_000, ...extra })
    cleanups.push(async () => { await peers.stop(); db.close() })
    return { dbPath, stateFile, db, service, peers }
  }
  return { dir, node, defer: fn => cleanups.push(fn) }
}

function seedLargeCandidates(service, count = 16) {
  // Chinese text avoids token redaction; ~360 KB per memory in JSON (memory + rev 1).
  const chunk = '字 '.repeat(45_000)
  const ids = []
  for (let i = 0; i < count; i++) {
    const row = service.create({
      title: `large-${i}`,
      content: `${i}:${chunk}`,
      topic_key: `large.${i}`,
      status: 'candidate',
    })
    ids.push(row.id)
  }
  return ids
}

async function pair(a, b) {
  await a.peers.start()
  await b.peers.start()
  const { invitation } = await a.peers.run({ action: 'invite' })
  await b.peers.run({ action: 'join', invitation })
  await a.peers.run({ action: 'approve', id: a.peers.status().pending[0].id })
}

function rawRpcTarget(from, to) {
  const f = JSON.parse(readFileSync(from.stateFile, 'utf8'))
  const t = JSON.parse(readFileSync(to.stateFile, 'utf8'))
  return { host: t.host, port: t.port, identity: f.id, key: f.peer.key }
}

const noStagingFiles = stateFile =>
  !existsSync(`${stateFile}.xfer-in.json`) && !existsSync(`${stateFile}.xfer-in.bin`) &&
  !existsSync(`${stateFile}.xfer-pull.json`) && !existsSync(`${stateFile}.xfer-pull.bin`)

test('真双端 >4 MiB 大库首次推送同步、单条增量走小包快路且暂存清空', async t => {
  const { node } = makeEnv(t)
  const a = node('Large-Push-A')
  const b = node('Large-Push-B')
  await pair(a, b)

  const ids = seedLargeCandidates(a.service, 16)
  const snapA = snapshots(a.db, a.service).get()
  const totalBytes = Buffer.byteLength(JSON.stringify(snapA.bundle))
  assert.ok(totalBytes > 5 * 1024 * 1024 && totalBytes < MAX_TRANSFER_BYTES)

  const t0 = performance.now()
  await a.peers.run({ action: 'sync' })
  const initialPushMs = Math.round(performance.now() - t0)

  assert.equal(a.peers.status().lastError, null)
  assert.equal(b.db.prepare('SELECT count(*) n FROM memories').get().n, 16)
  assert.equal(snapshots(b.db, b.service).get().stateKey, snapA.stateKey)
  assert.ok(noStagingFiles(a.stateFile) && noStagingFiles(b.stateFile))

  // Single-memory edit on A should use the small-packet incremental path (no staging files).
  const t1 = performance.now()
  a.service.edit(ids[0], { content: '大库后单条增量更新 A->B', reason: 'delta check' })
  await a.peers.run({ action: 'sync' })
  const deltaAMs = Math.round(performance.now() - t1)
  assert.equal(a.peers.status().lastError, null)
  assert.equal(b.db.prepare('SELECT content FROM memories WHERE id=?').get(ids[0]).content, '大库后单条增量更新 A->B')
  assert.ok(noStagingFiles(a.stateFile) && noStagingFiles(b.stateFile))

  // Single-memory edit on B flows back cleanly to A.
  const t2 = performance.now()
  b.service.edit(ids[1], { content: '大库后单条增量更新 B->A', reason: 'reverse delta' })
  await b.peers.run({ action: 'sync' })
  const deltaBMs = Math.round(performance.now() - t2)
  assert.equal(b.peers.status().lastError, null)
  assert.equal(a.db.prepare('SELECT content FROM memories WHERE id=?').get(ids[1]).content, '大库后单条增量更新 B->A')
  assert.ok(noStagingFiles(a.stateFile) && noStagingFiles(b.stateFile))
  console.log(`large-push bytes=${totalBytes} initialPushMs=${initialPushMs} deltaAMs=${deltaAMs} deltaBMs=${deltaBMs}`)
})

test('真双端 >4 MiB 大库首次拉取同步与发送端重启后断点续传', async t => {
  const { node, defer } = makeEnv(t)
  const a = node('Large-Pull-A')
  const b = node('Large-Pull-B')
  await pair(a, b)

  const ids = seedLargeCandidates(a.service, 16)
  const snapA = snapshots(a.db, a.service).get()
  const target = rawRpcTarget(b, a)
  const ac = new AbortController()
  const act = { host: '127.0.0.1', signal: ac.signal }
  defer(() => ac.abort())

  // Request chunked pull manifest from A and download first 3 chunks into B's pull staging.
  const reply = await rpc(target, 'pull', { base: null, chunked: true }, act)
  assert.equal(reply.chunked, true)
  const { chunked: _c, ...manifest } = reply
  const staging = createStaging(b.stateFile, 'pull')
  let offset = staging.begin(manifest)
  assert.equal(offset, 0)
  for (let i = 0; i < 3; i++) {
    const length = Math.min(manifest.chunkSize, manifest.totalBytes - offset)
    const ch = await rpc(target, 'pull_chunk', { transferId: manifest.transferId, offset, length }, act)
    offset = staging.append(ch)
  }
  assert.equal(offset, 3 * CHUNK_BYTES)
  assert.equal(b.db.prepare('SELECT count(*) n FROM memories').get().n, 0)
  assert.equal(b.db.prepare('SELECT count(*) n FROM sync_snapshots').get().n, 0)
  assert.ok(existsSync(`${b.stateFile}.xfer-pull.json`))

  // Restart A (drops in-memory outboundPull) and verify B resumes from offset 3 * CHUNK_BYTES.
  await a.peers.stop()
  const aRestarted = createPeers({ db: a.db, service: a.service, stateFile: a.stateFile, loopback: true, name: 'Large-Pull-A', syncIntervalMs: 60_000 })
  defer(() => aRestarted.stop())
  await aRestarted.start()

  // Prove pull_chunk returns 409 after A restart, then re-manifest keeps B's saved offset.
  const target2 = rawRpcTarget(b, a)
  await assert.rejects(
    () => rpc(target2, 'pull_chunk', { transferId: manifest.transferId, offset, length: Math.min(manifest.chunkSize, manifest.totalBytes - offset) }, act),
    { statusCode: 409 },
  )
  const t0 = performance.now()
  await b.peers.run({ action: 'sync' })
  const resumePullMs = Math.round(performance.now() - t0)

  assert.equal(b.peers.status().lastError, null)
  assert.equal(b.db.prepare('SELECT count(*) n FROM memories').get().n, 16)
  assert.equal(snapshots(b.db, b.service).get().stateKey, snapA.stateKey)
  assert.ok(!existsSync(`${b.stateFile}.xfer-pull.json`) && !existsSync(`${b.stateFile}.xfer-pull.bin`))

  // Single-memory edit on A after chunked pull uses small-packet push cleanly.
  a.service.edit(ids[2], { content: '大库拉取后增量编辑', reason: 'post-pull delta' })
  await aRestarted.run({ action: 'sync' })
  assert.equal(b.db.prepare('SELECT content FROM memories WHERE id=?').get(ids[2]).content, '大库拉取后增量编辑')
  assert.ok(noStagingFiles(a.stateFile) && noStagingFiles(b.stateFile))
  console.log(`large-pull resumeFrom=${offset} totalBytes=${manifest.totalBytes} resumePullMs=${resumePullMs}`)
})

test('push 中途断线、坏分块与错位偏移被拦截，基线不推进，接收端重启后续传且变更快照重置暂存', async t => {
  const { node, defer } = makeEnv(t)
  let nowMs = Date.parse('2026-12-24T04:20:00.000Z')
  const clock = () => nowMs
  const a = node('Resume-Push-A', { clock })
  const b = node('Resume-Push-B', { clock })
  await pair(a, b)

  seedLargeCandidates(a.service, 16)
  const snapA = snapshots(a.db, a.service).get()
  const pkt = packet(snapA, null, { maxBytes: MAX_TRANSFER_BYTES })
  const bytes = Buffer.from(JSON.stringify(pkt), 'utf8')
  const { manifest } = buildTransfer(pkt, bytes)
  const target = rawRpcTarget(a, b)
  const ac = new AbortController()
  const act = { host: '127.0.0.1', signal: ac.signal }
  defer(() => ac.abort())

  // Upload first 3 chunks then simulate disconnect.
  const begin1 = await rpc(target, 'push_begin', manifest, act)
  assert.deepEqual(begin1, { status: 'ok', offset: 0 })
  let offset = 0
  for (let i = 0; i < 3; i++) {
    const chunk = sliceChunk(bytes, offset, Math.min(CHUNK_BYTES, bytes.length - offset), manifest.transferId)
    const r = await rpc(target, 'push_chunk', chunk, act)
    offset = r.offset
  }
  assert.equal(offset, 3 * CHUNK_BYTES)

  // Receiver DB untouched and acceptedDigest still null.
  assert.equal(b.db.prepare('SELECT count(*) n FROM memories').get().n, 0)
  assert.equal(b.db.prepare('SELECT count(*) n FROM sync_snapshots').get().n, 0)
  const stBefore = await rpc(target, 'state', { digest: snapA.digest, stateKey: snapA.stateKey, approved: true }, act)
  assert.equal(stBefore.acceptedDigest, null)

  // Corrupted chunk SHA-256 rejected with 400; offset unchanged.
  const goodChunk3 = sliceChunk(bytes, offset, Math.min(CHUNK_BYTES, bytes.length - offset), manifest.transferId)
  const badBuf = Buffer.from(goodChunk3.data, 'base64url')
  badBuf[0] ^= 0xff
  await assert.rejects(
    () => rpc(target, 'push_chunk', { ...goodChunk3, data: badBuf.toString('base64url') }, act),
    { statusCode: 400 },
  )
  // Non-contiguous offset rejected with 409.
  await assert.rejects(
    () => rpc(target, 'push_chunk', { ...goodChunk3, offset: offset + 10 }, act),
    { statusCode: 409 },
  )
  // Early commit rejected with 409.
  await assert.rejects(
    () => rpc(target, 'push_commit', { transferId: manifest.transferId, payloadHash: manifest.payloadHash }, act),
    { statusCode: 409 },
  )

  // Restart receiver B and verify push_begin resumes at 3 * CHUNK_BYTES.
  await b.peers.stop()
  const bRestarted = createPeers({ db: b.db, service: b.service, stateFile: b.stateFile, loopback: true, name: 'Resume-Push-B', syncIntervalMs: 60_000, clock })
  defer(() => bRestarted.stop())
  await bRestarted.start()
  const targetB2 = rawRpcTarget(a, b)
  const resumed = await rpc(targetB2, 'push_begin', manifest, act)
  assert.deepEqual(resumed, { status: 'ok', offset: 3 * CHUNK_BYTES })

  // Finish uploading via normal sync and verify clean merge + staging removal.
  await a.peers.run({ action: 'sync' })
  assert.equal(a.peers.status().lastError, null)
  assert.equal(b.db.prepare('SELECT count(*) n FROM memories').get().n, 16)
  assert.ok(!existsSync(`${b.stateFile}.xfer-in.json`) && !existsSync(`${b.stateFile}.xfer-in.bin`))
  await bRestarted.run({ action: 'sync' })
  assert.equal(bRestarted.status().lastError, null)
  assert.ok(noStagingFiles(b.stateFile))

  // New snapshot invalidates an older partial upload instead of mixing chunks.
  const snapA2 = snapshots(a.db, a.service).get()
  const mExtra = a.service.create({ title: 'change-mid', content: '换快照测试', topic_key: 'swap.1', status: 'candidate' })
  const snapA3 = snapshots(a.db, a.service).get()
  const pkt3 = packet(snapA3, null, { maxBytes: MAX_TRANSFER_BYTES })
  const bytes3 = Buffer.from(JSON.stringify(pkt3), 'utf8')
  const { manifest: man3 } = buildTransfer(pkt3, bytes3)
  await rpc(targetB2, 'push_begin', man3, act)
  await rpc(targetB2, 'push_chunk', sliceChunk(bytes3, 0, CHUNK_BYTES, man3.transferId), act)
  assert.ok(existsSync(`${b.stateFile}.xfer-in.json`))

  const mExtra2 = a.service.create({ title: 'change-mid-2', content: '二次换快照', topic_key: 'swap.2', status: 'candidate' })
  const pkt4 = packet(snapshots(a.db, a.service).get(), null, { maxBytes: MAX_TRANSFER_BYTES })
  const bytes4 = Buffer.from(JSON.stringify(pkt4), 'utf8')
  const { manifest: man4 } = buildTransfer(pkt4, bytes4)
  const resetBegin = await rpc(targetB2, 'push_begin', man4, act)
  assert.deepEqual(resetBegin, { status: 'ok', offset: 0 })
  assert.notEqual(snapA2.digest, snapA3.digest)

  // Advancing clock past staging TTL expires and clears staging; revoke also clears staging.
  nowMs += TRANSFER_TTL_MS + 1000
  const afterTtl = await rpc(targetB2, 'push_begin', man4, act)
  assert.deepEqual(afterTtl, { status: 'ok', offset: 0 })
  assert.ok(existsSync(`${b.stateFile}.xfer-in.json`))
  await bRestarted.run({ action: 'revoke', id: bRestarted.status().peers[0].id })
  await delay(50)
  assert.ok(noStagingFiles(b.stateFile))
  assert.ok(mExtra.id && mExtra2.id)
})

test('超过 16 MiB 或伪造小包分块清单均被严格拒绝', async t => {
  const { node, defer } = makeEnv(t)
  const a = node('Limit-A')
  const b = node('Limit-B')
  await pair(a, b)

  const target = rawRpcTarget(a, b)
  const ac = new AbortController()
  const act = { host: '127.0.0.1', signal: ac.signal }
  defer(() => ac.abort())

  const fakeDigest = 'a'.repeat(64)
  // Reject totalBytes > 16 MiB with 413.
  await assert.rejects(
    () => rpc(target, 'push_begin', {
      transferId: fakeDigest, base: null, digest: fakeDigest,
      totalBytes: MAX_TRANSFER_BYTES + 1, chunkSize: CHUNK_BYTES, payloadHash: fakeDigest,
    }, act),
    { statusCode: 413 },
  )
  // Reject small packet (<= 4 MiB) trying to bypass normal push path with 400.
  await assert.rejects(
    () => rpc(target, 'push_begin', {
      transferId: fakeDigest, base: null, digest: fakeDigest,
      totalBytes: MAX_PACKET, chunkSize: CHUNK_BYTES, payloadHash: fakeDigest,
    }, act),
    { statusCode: 400 },
  )
  // Reject oversized local DB (> 16 MiB) on export without mutating receiver.
  const huge = '字 '.repeat(45_000)
  for (let i = 0; i < 48; i++) {
    a.service.create({ title: `h-${i}`, content: `${i}:${huge}`, topic_key: `h.${i}`, status: 'candidate' })
  }
  await a.peers.run({ action: 'sync' })
  assert.match(a.peers.status().lastError || '', /上限|413|16|超过/)
  assert.equal(b.db.prepare('SELECT count(*) n FROM memories').get().n, 0)
  assert.ok(noStagingFiles(b.stateFile))
})

test('并发推送遭遇 409 时仅在对方已收到同一版本才视为收敛，保留真实冲突、坏包、凭据失效与断线报错', async t => {
  const { node, defer } = makeEnv(t)
  const a = node('Race-A')
  const emptyDb = openDb(':memory:')
  defer(() => emptyDb.close())
  const emptySnap = snapshots(emptyDb, createVersioning(emptyDb)).get()
  seedLargeCandidates(a.service, 16)
  const snapA = snapshots(a.db, a.service).get()

  const peerId = randomUUID()
  const peerKey = secret()
  let mode = 'idle'
  let stateCalls = 0
  let pushChunkCalls = 0

  const srv = listener({
    loopback: true,
    credential: identity => (identity === JSON.parse(readFileSync(a.stateFile, 'utf8')).id ? peerKey : null),
    dispatch(route) {
      if (route === 'state') {
        stateCalls++
        const converged = mode === 'idle' || (mode === 'converged-409' && stateCalls >= 2)
        if (mode === 'auth-on-confirm' && stateCalls >= 2) fail(401)
        return converged
          ? { digest: snapA.digest, stateKey: snapA.stateKey, approved: true, acceptedDigest: snapA.digest, chunked: true }
          : { digest: emptySnap.digest, stateKey: emptySnap.stateKey, approved: true, acceptedDigest: null, chunked: true }
      }
      if (route === 'pull') return packet(emptySnap, null)
      if (route === 'push_begin') return { status: 'ok', offset: 0 }
      if (route === 'push_chunk') {
        pushChunkCalls++
        if (mode === 'bad-400') fail(400)
        fail(409)
      }
      fail(400)
    },
  })
  defer(() => srv.close())
  const srvPort = await srv.listen('127.0.0.1', 0)

  await a.peers.start()
  const { invitation } = await a.peers.run({ action: 'invite' })
  const decoded = JSON.parse(Buffer.from(invitation, 'base64url').toString('utf8'))
  const ac = new AbortController()
  defer(() => ac.abort())
  await rpc({ host: decoded.h, port: decoded.p, identity: decoded.i, key: decoded.k }, 'join', {
    id: peerId, name: 'Race-B', key: peerKey, host: '127.0.0.1', port: srvPort,
  }, { host: '127.0.0.1', signal: ac.signal })
  await a.peers.run({ action: 'approve', id: a.peers.status().pending[0].id })

  const runMode = async next => {
    mode = next
    stateCalls = 0
    pushChunkCalls = 0
    await a.peers.run({ action: 'sync' })
    return a.peers.status()
  }

  // False 409 after receiver concurrently pulled snapA and cleared push staging.
  let status = await runMode('converged-409')
  assert.equal(status.lastError, null)
  assert.equal(status.peers[0].online, true)
  assert.equal(stateCalls, 2)
  assert.equal(pushChunkCalls, 1)

  // Real 409 when receiver does NOT have snapA stays surfaced.
  status = await runMode('real-409')
  assert.equal(status.lastError, '设备状态已变化，请重试')
  assert.equal(status.peers[0].online, false)
  assert.equal(stateCalls, 2)

  // Corrupt/invalid 400 is never masked or retried via state confirmation.
  status = await runMode('bad-400')
  assert.equal(status.lastError, '配对或同步数据无效')
  assert.equal(status.peers[0].online, false)
  assert.equal(stateCalls, 1)

  // Revocation/auth failure during state confirmation surfaces immediately.
  status = await runMode('auth-on-confirm')
  assert.equal(status.lastError, '对方已撤销配对或凭据失效，请重新配对')
  assert.equal(status.peers[0].online, false)
  assert.equal(stateCalls, 2)

  // Disconnect stays surfaced as offline error.
  await srv.close()
  await a.peers.run({ action: 'sync' })
  status = a.peers.status()
  assert.equal(status.peers[0].online, false)
  assert.ok(status.lastError)
})
