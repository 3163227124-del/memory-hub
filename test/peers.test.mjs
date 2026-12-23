import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { openDb } from '../server/db.js'
import { createVersioning } from '../server/versioning.mjs'
import { createPeers } from '../server/peers.mjs'
import { snapshots } from '../server/peer-bundle.mjs'
import { rpc } from '../server/peer-transport.mjs'

function makeEnv(t) {
  const dir = mkdtempSync(join(tmpdir(), 'mh-peers-'))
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

test('默认零监听，配对前不传输；完成邀请、加入、批准、双向增量同步、空闲零快照、撤销与重启不自启', async t => {
  const { node, defer } = makeEnv(t)
  const a = node('Win-Desktop')
  const b = node('Mac-Laptop')

  // Seed one local session + memory on A (raw session must NOT travel to B).
  a.db.prepare(`INSERT INTO projects(id,name,slug,root_paths_json,git_remote,devices_json,created_at,updated_at)
    VALUES('proj-shared','shared-app','shared-app','["C:/code/shared-app"]','github.com/example/shared-app','["Win-Desktop"]','2026-12-24T00:00:00.000Z','2026-12-24T00:00:00.000Z')`).run()
  a.db.prepare(`INSERT INTO sessions(id,source,external_id,project_id,title,message_count,content_hash)
    VALUES('codex:private-raw','codex','private-raw','proj-shared','DO NOT SEND RAW SESSION',1,'h1')`).run()
  a.db.prepare(`INSERT INTO messages(id,session_id,seq,role,content,token_estimate)
    VALUES('m-raw','codex:private-raw',0,'user','SECRET RAW TRANSCRIPT LINE',10)`).run()
  const memA = a.service.create({
    project_id: 'proj-shared',
    title: '导出尺寸',
    content: '默认宽度 1200px',
    topic_key: 'image.width',
    source_session_id: 'codex:private-raw',
    source_message_id: 'm-raw',
  })

  await a.peers.start()
  await b.peers.start()
  assert.equal(a.peers.status().enabled, false)
  assert.equal(b.peers.status().enabled, false)
  assert.deepEqual(a.peers.status().peers, [])
  assert.deepEqual(b.peers.status().peers, [])

  // Invite on A, reject malformed invite on B.
  const { invitation, expiresAt } = await a.peers.run({ action: 'invite' })
  assert.ok(invitation.length >= 16 && Date.parse(expiresAt) > Date.now())
  assert.equal(a.peers.status().enabled, true)
  await assert.rejects(() => b.peers.run({ action: 'join', invitation: 'invalid-invite-value' }))

  // B joins using valid single-use invite; A must approve before sync.
  await b.peers.run({ action: 'join', invitation })
  assert.equal(a.peers.status().pending.length, 1)
  assert.equal(a.peers.status().pending[0].name, 'Mac-Laptop')
  assert.equal(b.peers.status().pending.length, 0)
  // Replay of consumed single-use invite must fail.
  const c = node('Rogue-Device')
  await assert.rejects(() => c.peers.run({ action: 'join', invitation }))
  // Before approval, B must have zero memories from A.
  assert.equal(b.db.prepare('SELECT count(*) n FROM memories').get().n, 0)

  // Approve on A triggers initial bidirectional sync over TLS 1.3 PSK.
  const startInitial = performance.now()
  await a.peers.run({ action: 'approve', id: a.peers.status().pending[0].id })
  const initialMs = Math.round(performance.now() - startInitial)

  assert.equal(a.peers.status().pending.length, 0)
  assert.equal(a.peers.status().peers.length, 1)
  assert.equal(a.peers.status().peers[0].online, true)
  assert.equal(b.peers.status().peers.length, 1)
  assert.equal(b.db.prepare('SELECT count(*) n FROM memories').get().n, 1)
  assert.equal(b.db.prepare('SELECT count(*) n FROM sessions').get().n, 0)
  assert.equal(b.db.prepare('SELECT count(*) n FROM messages').get().n, 0)
  assert.equal(b.db.prepare('SELECT source_excerpt FROM memories').get().source_excerpt, 'SECRET RAW TRANSCRIPT LINE')

  // Idle sync must NOT add rows to sync_snapshots (even with distinct inbox timestamps)!
  const snapsBeforeIdle = a.db.prepare('SELECT count(*) n FROM sync_snapshots').get().n
  const snapsBeforeIdleB = b.db.prepare('SELECT count(*) n FROM sync_snapshots').get().n
  await a.peers.run({ action: 'sync' })
  await a.peers.run({ action: 'sync' })
  assert.equal(a.db.prepare('SELECT count(*) n FROM sync_snapshots').get().n, snapsBeforeIdle)
  assert.equal(b.db.prepare('SELECT count(*) n FROM sync_snapshots').get().n, snapsBeforeIdleB)

  // Bidirectional delta edit + latency measurement.
  const editStart = performance.now()
  a.service.edit(memA.id, { content: '默认宽度 1600px', reason: '高清屏' })
  await a.peers.run({ action: 'sync' })
  const deltaMs = Math.round(performance.now() - editStart)
  assert.equal(b.db.prepare('SELECT content FROM memories WHERE id=?').get(memA.id).content, '默认宽度 1600px')
  assert.equal(b.db.prepare('SELECT rev_count FROM memories WHERE id=?').get(memA.id).rev_count, 2)

  // Concurrent edit on B flows back to A cleanly.
  const memB = b.service.create({ project_id: 'proj-shared', title: '主题色', content: '默认采用暖白与陶土色', topic_key: 'ui.theme' })
  await a.peers.run({ action: 'sync' })
  assert.equal(a.db.prepare('SELECT content FROM memories WHERE id=?').get(memB.id).content, '默认采用暖白与陶土色')
  console.log(`peer-loopback initialMs=${initialMs} deltaMs=${deltaMs}`)

  // Pause keeps peer info, prevents restart auto-listener.
  await a.peers.run({ action: 'disable' })
  assert.equal(a.peers.status().enabled, false)
  assert.equal(a.peers.status().peers.length, 1)
  await a.peers.stop()
  const aRestarted = createPeers({ db: a.db, service: a.service, stateFile: a.stateFile, loopback: true, name: 'Win-Desktop', syncIntervalMs: 60_000 })
  defer(() => aRestarted.stop())
  await aRestarted.start()
  assert.equal(aRestarted.status().enabled, false)
  // Resume via sync, verify remote is still reachable, then revoke from A.
  await aRestarted.run({ action: 'sync' })
  assert.equal(aRestarted.status().peers[0].online, true)
  const peerId = aRestarted.status().peers[0].id
  await aRestarted.run({ action: 'revoke', id: peerId })
  await delay(60)
  assert.equal(aRestarted.status().enabled, false)
  assert.equal(aRestarted.status().peers.length, 0)
  assert.equal(b.peers.status().peers.length, 0)
  assert.equal(b.peers.status().enabled, false)
})

test('过期邀请与拒绝配对不能建立同步', async t => {
  const { node } = makeEnv(t)
  let nowMs = Date.parse('2026-12-24T02:00:00.000Z')
  const clock = () => nowMs
  const a = node('Host', { clock, inviteTtlMs: 1000 })
  const b = node('Guest', { clock, inviteTtlMs: 1000 })

  const { invitation } = await a.peers.run({ action: 'invite' })
  nowMs += 2000
  await assert.rejects(() => b.peers.run({ action: 'join', invitation }))

  const { invitation: inv2 } = await a.peers.run({ action: 'invite' })
  await b.peers.run({ action: 'join', invitation: inv2 })
  assert.equal(a.peers.status().pending.length, 1)
  await a.peers.run({ action: 'reject', id: a.peers.status().pending[0].id })
  assert.equal(a.peers.status().pending.length, 0)
  assert.equal(a.peers.status().enabled, false)
})

test('批准前重启保留角色，阻止访客自提升，并支持重启后正常批准与访客重启接收批准', async t => {
  const { node, defer } = makeEnv(t)
  const a = node('Inviter-Host')
  const b = node('Joiner-Guest')

  const { invitation } = await a.peers.run({ action: 'invite' })
  await b.peers.run({ action: 'join', invitation })
  const pendingId = a.peers.status().pending[0].id
  const bState = JSON.parse(readFileSync(b.stateFile, 'utf8'))

  // Restart both inviter and guest while waiting.
  await a.peers.stop()
  await b.peers.stop()
  const a2 = createPeers({ db: a.db, service: a.service, stateFile: a.stateFile, loopback: true, name: 'Inviter-Host', syncIntervalMs: 60_000 })
  const b2 = createPeers({ db: b.db, service: b.service, stateFile: b.stateFile, loopback: true, name: 'Joiner-Guest', syncIntervalMs: 60_000 })
  defer(() => a2.stop())
  defer(() => b2.stop())
  await a2.start()
  await b2.start()

  assert.equal(a2.status().pending.length, 1)
  assert.equal(a2.status().pending[0].id, pendingId)
  assert.equal(a2.status().peers.length, 0)

  // Waiting guest attempting to promote inviter must fail with 403.
  const aState = JSON.parse(readFileSync(a.stateFile, 'utf8'))
  const snapB = snapshots(b.db, b.service).get()
  const ac = new AbortController()
  try {
    await assert.rejects(
      () => rpc(
        { host: aState.host, port: aState.port, identity: bState.id, key: bState.peer.key },
        'state',
        { digest: snapB.digest, stateKey: snapB.stateKey, approved: true },
        { host: '127.0.0.1', signal: ac.signal },
      ),
      { statusCode: 403 },
    )
  } finally { ac.abort() }
  assert.equal(a2.status().peers.length, 0)
  assert.equal(a2.status().pending.length, 1)

  // Explicit approval on restarted inviter promotes restarted guest cleanly.
  const memA = a.service.create({ title: '重启后同步', content: '双方持久化角色均正常', topic_key: 'pair.persist' })
  await a2.run({ action: 'approve', id: pendingId })
  assert.equal(a2.status().pending.length, 0)
  assert.equal(a2.status().peers.length, 1)
  assert.equal(b2.status().peers.length, 1)
  assert.equal(b.db.prepare('SELECT content FROM memories WHERE id=?').get(memA.id).content, '双方持久化角色均正常')
})

test('旧版缺角色 waiting 记录被安全清除并要求重配，旧版 approved 记录保持可用', async t => {
  const { node, defer } = makeEnv(t)
  const a = node('Legacy-Wait')
  const b = node('Peer-B')
  const { invitation } = await a.peers.run({ action: 'invite' })
  await b.peers.run({ action: 'join', invitation })
  const bState = JSON.parse(readFileSync(b.stateFile, 'utf8'))
  const aRaw = JSON.parse(readFileSync(a.stateFile, 'utf8'))
  const aId = aRaw.id
  await a.peers.stop()

  // Strip role from stored waiting peer to simulate a pre-fix config file.
  const { role: _dropWaitRole, ...legacyWaitingPeer } = aRaw.peer
  writeFileSync(a.stateFile, JSON.stringify({ ...aRaw, peer: legacyWaitingPeer }), 'utf8')

  const aLoaded = createPeers({ db: a.db, service: a.service, stateFile: a.stateFile, loopback: true, name: 'Legacy-Wait', syncIntervalMs: 60_000 })
  defer(() => aLoaded.stop())
  await aLoaded.start()
  assert.equal(aLoaded.status().enabled, false)
  assert.equal(aLoaded.status().peers.length, 0)
  assert.equal(aLoaded.status().pending.length, 0)
  assert.match(aLoaded.status().lastError || '', /旧版待批准配对记录/)
  const cleared = JSON.parse(readFileSync(a.stateFile, 'utf8'))
  assert.equal(cleared.id, aId)
  assert.equal(cleared.enabled, false)
  assert.equal(cleared.peer, null)

  // Reset B and confirm fresh pairing succeeds afterwards.
  await b.peers.run({ action: 'revoke', id: bState.peer.id })
  const { invitation: freshInv } = await aLoaded.run({ action: 'invite' })
  assert.equal(aLoaded.status().lastError, null)
  await b.peers.run({ action: 'join', invitation: freshInv })
  await aLoaded.run({ action: 'approve', id: aLoaded.status().pending[0].id })
  assert.equal(aLoaded.status().peers.length, 1)
  await aLoaded.stop()

  // Strip role from stored approved peer to simulate an existing v1 approved device.
  const aApproved = JSON.parse(readFileSync(a.stateFile, 'utf8'))
  const { role: _dropApprovedRole, ...legacyApprovedPeer } = aApproved.peer
  writeFileSync(a.stateFile, JSON.stringify({ ...aApproved, peer: legacyApprovedPeer }), 'utf8')
  const aApprovedReload = createPeers({ db: a.db, service: a.service, stateFile: a.stateFile, loopback: true, name: 'Legacy-Wait', syncIntervalMs: 60_000 })
  defer(() => aApprovedReload.stop())
  await aApprovedReload.start()
  assert.equal(aApprovedReload.status().peers.length, 1)
  assert.equal(aApprovedReload.status().lastError, null)
  const m = a.service.create({ title: '旧版已批准', content: '升级后仍可正常同步', topic_key: 'legacy.ok' })
  await aApprovedReload.run({ action: 'sync' })
  assert.equal(b.db.prepare('SELECT content FROM memories WHERE id=?').get(m.id).content, '升级后仍可正常同步')
})

test('严格一对一：waiting 与 approved 期间拒绝重复 invite 与 join，显式撤销后可重新配对', async t => {
  const { node } = makeEnv(t)
  const a = node('Host')
  const b = node('Guest-1')
  const c = node('Guest-2')

  // Regenerating an unused invite before anyone joins still works, replacing the prior invite.
  const { invitation: invOld } = await a.peers.run({ action: 'invite' })
  const { invitation: invNew } = await a.peers.run({ action: 'invite' })
  await assert.rejects(() => b.peers.run({ action: 'join', invitation: invOld }))
  await b.peers.run({ action: 'join', invitation: invNew })

  // Waiting inviter and waiting guest both block new invite/join with 409.
  await assert.rejects(() => a.peers.run({ action: 'invite' }), { statusCode: 409 })
  await assert.rejects(() => a.peers.run({ action: 'join', invitation: invNew }), { statusCode: 409 })
  await assert.rejects(() => b.peers.run({ action: 'invite' }), { statusCode: 409 })
  await assert.rejects(() => b.peers.run({ action: 'join', invitation: invNew }), { statusCode: 409 })

  // Approved state also blocks invite/join without disturbing the existing pair.
  await a.peers.run({ action: 'approve', id: a.peers.status().pending[0].id })
  await assert.rejects(() => a.peers.run({ action: 'invite' }), { statusCode: 409 })
  const { invitation: cInv } = await c.peers.run({ action: 'invite' })
  await assert.rejects(() => a.peers.run({ action: 'join', invitation: cInv }), { statusCode: 409 })
  assert.equal(a.peers.status().peers.length, 1)
  assert.equal(a.peers.status().peers[0].name, 'Guest-1')

  // Explicit revoke unblocks pairing with Guest-2.
  await a.peers.run({ action: 'revoke', id: a.peers.status().peers[0].id })
  await delay(50)
  await a.peers.run({ action: 'join', invitation: cInv })
  await c.peers.run({ action: 'approve', id: c.peers.status().pending[0].id })
  assert.equal(a.peers.status().peers[0].name, 'Guest-2')
  assert.equal(c.peers.status().peers[0].name, 'Host')
})

test('push 命中 acceptedDigest 增量基线，总库超 4 MiB 时主动推送仍可完成', async t => {
  const { node } = makeEnv(t)
  const a = node('Big-Push-A')
  const b = node('Big-Push-B')

  const { invitation } = await a.peers.run({ action: 'invite' })
  await b.peers.run({ action: 'join', invitation })
  await a.peers.run({ action: 'approve', id: a.peers.status().pending[0].id })

  const chunk = '字 '.repeat(45_000)
  for (let i = 0; i < 10; i++) {
    a.service.create({ title: `big-${i}`, content: `${i}:${chunk}`, topic_key: `big.${i}`, status: 'candidate' })
  }
  const initialBytes = Buffer.byteLength(JSON.stringify(snapshots(a.db, a.service).get().bundle))
  assert.ok(initialBytes < 4 * 1024 * 1024)
  await a.peers.run({ action: 'sync' })
  assert.equal(b.db.prepare('SELECT count(*) n FROM memories').get().n, 10)
  assert.equal(a.peers.status().lastError, null)

  // Push 3 more non-conflicting candidates so total bundle > 4 MiB while delta < 4 MiB.
  for (let i = 10; i < 13; i++) {
    a.service.create({ title: `big-${i}`, content: `${i}:${chunk}`, topic_key: `big.${i}`, status: 'candidate' })
  }
  const grownBytes = Buffer.byteLength(JSON.stringify(snapshots(a.db, a.service).get().bundle))
  assert.ok(grownBytes > 4 * 1024 * 1024)
  await a.peers.run({ action: 'sync' })
  assert.equal(a.peers.status().lastError, null)
  assert.equal(b.db.prepare('SELECT count(*) n FROM memories').get().n, 13)
})

test('项目 updated_at 变化不破坏空闲收敛；摘要未变时跳过重复拉推且不虚增 lastSyncAt', async t => {
  const { node } = makeEnv(t)
  let nowMs = Date.parse('2026-12-24T04:00:00.000Z')
  const clock = () => nowMs
  const a = node('Conv-A', { clock })
  const b = node('Conv-B', { clock })

  const { invitation } = await a.peers.run({ action: 'invite' })
  await b.peers.run({ action: 'join', invitation })
  await a.peers.run({ action: 'approve', id: a.peers.status().pending[0].id })

  a.db.prepare(`INSERT INTO projects(id,name,slug,root_paths_json,git_remote,devices_json,created_at,updated_at)
    VALUES('proj-conv','conv-app','conv-app','["C:/code/conv"]','github.com/example/conv','["Conv-A"]','2026-12-24T00:00:00.000Z','2026-12-24T00:00:00.000Z')`).run()
  a.service.create({ project_id: 'proj-conv', title: '结论', content: '保持收敛', topic_key: 'conv.k' })
  await a.peers.run({ action: 'sync' })

  const snapsA0 = a.db.prepare('SELECT count(*) n FROM sync_snapshots').get().n
  const snapsB0 = b.db.prepare('SELECT count(*) n FROM sync_snapshots').get().n
  const lastSync0 = a.peers.status().peers[0].lastSyncAt

  // Simulate import.mjs updating projects.updated_at on local session scan.
  nowMs += 5000
  a.db.prepare('UPDATE projects SET updated_at=? WHERE id=?').run(new Date(nowMs).toISOString(), 'proj-conv')
  await a.peers.run({ action: 'sync' })
  assert.equal(a.db.prepare('SELECT count(*) n FROM sync_snapshots').get().n, snapsA0)
  assert.equal(b.db.prepare('SELECT count(*) n FROM sync_snapshots').get().n, snapsB0)
  assert.equal(a.peers.status().peers[0].lastSyncAt, new Date(nowMs).toISOString())
  assert.notEqual(a.peers.status().peers[0].lastSyncAt, lastSync0)

  // Simulate project description edit that current bundle importer does not overwrite.
  nowMs += 5000
  a.db.prepare("UPDATE projects SET description='new desc' WHERE id='proj-conv'").run()
  const syncBeforeDiv = a.peers.status().peers[0].lastSyncAt
  await a.peers.run({ action: 'sync' })
  const snapsA1 = a.db.prepare('SELECT count(*) n FROM sync_snapshots').get().n
  const snapsB1 = b.db.prepare('SELECT count(*) n FROM sync_snapshots').get().n
  assert.equal(a.peers.status().peers[0].lastSyncAt, syncBeforeDiv)

  // Subsequent idle sync with identical digests skips pull/push and writes zero snapshots.
  nowMs += 5000
  await a.peers.run({ action: 'sync' })
  await a.peers.run({ action: 'sync' })
  assert.equal(a.db.prepare('SELECT count(*) n FROM sync_snapshots').get().n, snapsA1)
  assert.equal(b.db.prepare('SELECT count(*) n FROM sync_snapshots').get().n, snapsB1)
  assert.equal(a.peers.status().peers[0].lastSyncAt, syncBeforeDiv)
})

test('同步进行中调用 revoke 不会残留在线状态或对端记录', async t => {
  const { node } = makeEnv(t)
  const a = node('Race-A')
  const b = node('Race-B')
  const { invitation } = await a.peers.run({ action: 'invite' })
  await b.peers.run({ action: 'join', invitation })
  await a.peers.run({ action: 'approve', id: a.peers.status().pending[0].id })
  const peerId = a.peers.status().peers[0].id
  a.service.create({ title: '竞态测试', content: '同步时撤销', topic_key: 'race.k' })
  await Promise.all([
    a.peers.run({ action: 'sync' }),
    a.peers.run({ action: 'revoke', id: peerId }),
  ])
  await delay(60)
  assert.equal(a.peers.status().peers.length, 0)
  assert.equal(a.peers.status().enabled, false)
  assert.equal(b.peers.status().peers.length, 0)
  assert.equal(b.peers.status().enabled, false)
})
