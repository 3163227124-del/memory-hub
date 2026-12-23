import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { openDb } from '../server/db.js'
import { createApp } from '../server/app.js'

const mcpEntry = fileURLToPath(new URL('../server/mcp.ts', import.meta.url))
// Short poll interval injected only in this test to verify periodic auto-sync without waiting 30s.
const TEST_SYNC_INTERVAL_MS = 250

async function waitFor(fn, { timeoutMs = 8000, intervalMs = 50, label = 'condition' } = {}) {
  const startedAt = performance.now()
  let lastValue
  while (performance.now() - startedAt < timeoutMs) {
    lastValue = await fn()
    if (lastValue) {
      return { value: lastValue, elapsedMs: Math.round(performance.now() - startedAt) }
    }
    await delay(intervalMs)
  }
  assert.fail(`Timed out waiting for ${label} after ${Math.round(performance.now() - startedAt)}ms (last=${JSON.stringify(lastValue)})`)
}

function spawnMcp(dbPath, cleanups) {
  const child = spawn(process.execPath, [mcpEntry], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, MEMORY_HUB_DB: dbPath },
  })
  let stderrText = ''
  let buffer = ''
  let nextId = 1
  const pending = new Map()

  child.stderr.setEncoding('utf8')
  child.stderr.on('data', chunk => { stderrText += chunk })

  child.stdout.setEncoding('utf8')
  child.stdout.on('data', chunk => {
    buffer += chunk
    while (true) {
      const idx = buffer.indexOf('\n')
      if (idx === -1) break
      const line = buffer.slice(0, idx).trim()
      buffer = buffer.slice(idx + 1)
      if (!line) continue
      const msg = JSON.parse(line)
      const entry = pending.get(msg.id)
      if (!entry) continue
      pending.delete(msg.id)
      clearTimeout(entry.timer)
      entry.resolve(msg)
    }
  })

  child.once('exit', (code, signal) => {
    for (const entry of pending.values()) {
      clearTimeout(entry.timer)
      entry.reject(new Error(`MCP exited early (code=${code}, signal=${signal}): ${stderrText}`))
    }
    pending.clear()
  })

  function send(frame) {
    child.stdin.write(JSON.stringify(frame) + '\n')
  }

  function request(method, params = {}, timeoutMs = 5000) {
    const id = nextId++
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id)
        reject(new Error(`MCP timeout waiting for ${method} (${timeoutMs}ms): ${stderrText}`))
      }, timeoutMs)
      pending.set(id, { resolve, reject, timer })
      send({ jsonrpc: '2.0', id, method, params })
    })
  }

  async function call(name, args = {}) {
    const reply = await request('tools/call', { name, arguments: args })
    assert.equal(reply.error, undefined, `${name} returned JSON-RPC error: ${JSON.stringify(reply.error)}`)
    const text = reply.result?.content?.[0]?.text ?? ''
    assert.equal(reply.result?.isError, false, `${name} failed: ${text}`)
    return JSON.parse(text)
  }

  cleanups.push(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      child.stdin.end()
      const exited = await Promise.race([
        once(child, 'exit').then(() => true),
        delay(2000).then(() => false),
      ])
      if (!exited) {
        child.kill()
        await once(child, 'exit').catch(() => {})
      }
    }
  })

  return {
    child,
    pid: child.pid,
    get stderr() { return stderrText },
    async init() {
      const reply = await request('initialize', {
        protocolVersion: '2025-11-25',
        capabilities: {},
        clientInfo: { name: 'peer-mcp-regression', version: '1.0.0' },
      })
      assert.equal(reply.error, undefined)
      send({ jsonrpc: '2.0', method: 'notifications/initialized' })
      return reply.result
    },
    call,
  }
}

async function startNode(label, dir, cleanups, { syncIntervalMs = TEST_SYNC_INTERVAL_MS } = {}) {
  const dbPath = join(dir, `${label}.db`)
  const stateFile = join(dir, `${label}.peer.json`)
  const db = openDb(dbPath)
  const app = createApp({
    db,
    paths: {},
    peerOptions: {
      loopback: true,
      syncIntervalMs,
      stateFile,
      name: label,
    },
  })
  const server = app.listen(0, '127.0.0.1')
  await once(server, 'listening')
  await app.locals.peers.start()
  const baseUrl = `http://127.0.0.1:${server.address().port}`

  cleanups.push(async () => {
    await new Promise(resolve => server.close(() => resolve()))
    await app.locals.peers.stop()
    db.close()
  })

  async function api(method, path, body) {
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers: body === undefined ? undefined : { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const data = await res.json()
    assert.ok(res.ok, `${label} ${method} ${path} failed (${res.status}): ${JSON.stringify(data)}`)
    return data
  }

  return { label, dbPath, stateFile, db, app, baseUrl, api }
}

test('对端 MCP 全链路：候选审批、常驻进程跨进程自动同步、续接、双向冲突与原会话隔离', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'mh-peer-mcp-'))
  const cleanups = []
  t.after(async () => {
    for (const fn of cleanups.reverse()) await fn()
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  })

  const nodeA = await startNode('Peer-A', dir, cleanups)
  const nodeB = await startNode('Peer-B', dir, cleanups)

  // Seed one project plus raw sessions on A; unreferenced raw lines and session titles must stay on A.
  const linkedTitle = 'RAW_LINKED_TITLE_NO_LEAK'
  const linkedExcerpt = '被引用摘录用于溯源核对'
  const linkedPrivate = 'RAW_UNREFERENCED_TRANSCRIPT_NO_LEAK'
  const otherTitle = 'RAW_OTHER_TITLE_NO_LEAK'
  const otherPrivate = 'RAW_OTHER_TRANSCRIPT_NO_LEAK'

  nodeA.db.prepare(`INSERT INTO projects(id,name,slug,description,root_paths_json,git_remote,devices_json,created_at,updated_at)
    VALUES('proj-chain','chain-app','chain-app','验证对端 MCP 链路与续接','[]','github.com/example/chain-app','["Peer-A"]','2026-12-24T00:00:00.000Z','2026-12-24T00:00:00.000Z')`).run()
  nodeA.db.prepare(`INSERT INTO sessions(id,source,external_id,project_id,title,message_count,content_hash)
    VALUES('codex:linked-session','codex','linked-session','proj-chain',?,2,'h-linked')`).run(linkedTitle)
  nodeA.db.prepare(`INSERT INTO messages(id,session_id,seq,role,content,token_estimate)
    VALUES('msg-linked-excerpt','codex:linked-session',0,'user',?,10),
          ('msg-linked-private','codex:linked-session',1,'assistant',?,10)`).run(linkedExcerpt, linkedPrivate)
  nodeA.db.prepare(`INSERT INTO sessions(id,source,external_id,project_id,title,message_count,content_hash)
    VALUES('codex:other-session','codex','other-session','proj-chain',?,1,'h-other')`).run(otherTitle)
  nodeA.db.prepare(`INSERT INTO messages(id,session_id,seq,role,content,token_estimate)
    VALUES('msg-other-private','codex:other-session',0,'user',?,10)`).run(otherPrivate)

  // Spawn B's real stdio MCP process before pairing and keep the exact same PID alive throughout.
  const mcpB = spawnMcp(nodeB.dbPath, cleanups)
  await mcpB.init()
  const bPid = mcpB.pid
  assert.equal(mcpB.child.exitCode, null)
  assert.deepEqual(await mcpB.call('memory_list'), [])

  // Pair A and B over loopback TLS via Web /api/peers endpoints.
  const inviteRes = await nodeA.api('POST', '/api/peers', { action: 'invite' })
  await nodeB.api('POST', '/api/peers', { action: 'join', invitation: inviteRes.invitation })
  const pendingId = (await nodeA.api('GET', '/api/peers')).pending[0].id
  await nodeA.api('POST', '/api/peers', { action: 'approve', id: pendingId })

  assert.equal((await nodeA.api('GET', '/api/peers')).peers[0].online, true)
  assert.equal((await nodeB.api('GET', '/api/peers')).peers.length, 1)

  // 1. A Web creates candidate memory -> synced to B -> persistent B MCP hides it by default.
  const candidate = await nodeA.api('POST', '/api/memories', {
    project_id: 'proj-chain',
    title: '缓存策略候选',
    content: '默认启用本地缓存 300 秒',
    topic_key: 'cache.ttl',
    category: 'project',
    status: 'candidate',
    source_session_id: 'codex:linked-session',
    source_message_id: 'msg-linked-excerpt',
  })
  assert.equal(candidate.status, 'candidate')

  const { value: syncedCandidate, elapsedMs: candidateSyncMs } = await waitFor(async () => {
    const rows = await mcpB.call('memory_search', { query: '缓存策略候选', status: 'candidate' })
    return rows.find(row => row.id === candidate.id) || null
  }, { label: 'candidate memory on B MCP' })
  assert.equal(syncedCandidate.status, 'candidate')
  assert.equal(syncedCandidate.source_excerpt, linkedExcerpt)
  assert.equal(mcpB.pid, bPid)
  assert.equal(mcpB.child.exitCode, null)

  assert.deepEqual(await mcpB.call('memory_search', { query: '缓存策略候选' }), [])
  assert.deepEqual(await mcpB.call('memory_list', { project_id: 'proj-chain' }), [])
  assert.equal((await mcpB.call('memory_list', { project_id: 'proj-chain', status: 'candidate' })).length, 1)
  const resumeBeforeApprove = await mcpB.call('project_resume_pack', { project_id: 'proj-chain' })
  assert.deepEqual(resumeBeforeApprove.decisions, [])
  assert.deepEqual(resumeBeforeApprove.sources, [])

  // 2. A Web approves candidate -> persistent B MCP recalls it by default and builds project resume pack.
  await nodeA.api('POST', `/api/memories/${candidate.id}/approve`, { reason: '确认上线' })
  const { value: approvedOnB, elapsedMs: approveSyncMs } = await waitFor(async () => {
    const rows = await mcpB.call('memory_search', { query: '缓存策略候选' })
    return rows.find(row => row.id === candidate.id && row.status === 'active') || null
  }, { label: 'approved memory on B MCP' })
  assert.equal(approvedOnB.rev_count, 2)
  assert.deepEqual(await mcpB.call('memory_search', { query: '缓存策略候选', status: 'candidate' }), [])
  assert.equal((await mcpB.call('memory_list', { project_id: 'proj-chain' })).length, 1)

  const projectsOnB = await mcpB.call('project_list')
  assert.ok(projectsOnB.some(p => p.id === 'proj-chain' && p.name === 'chain-app'))

  const resumeAfterApprove = await mcpB.call('project_resume_pack', { project_id: 'proj-chain' })
  assert.equal(resumeAfterApprove.project.id, 'proj-chain')
  assert.ok(resumeAfterApprove.decisions.some(m => m.id === candidate.id))
  assert.ok(resumeAfterApprove.sources.some(s => s.memory_id === candidate.id && s.rev_no === 2 && s.excerpt === linkedExcerpt))
  assert.match(resumeAfterApprove.markdown, /缓存策略候选/)
  assert.match(resumeAfterApprove.prompt, /300 秒/)

  // 3. Raw sessions and messages must never leak to B.
  assert.equal(nodeB.db.prepare('SELECT count(*) n FROM sessions').get().n, 0)
  assert.equal(nodeB.db.prepare('SELECT count(*) n FROM messages').get().n, 0)
  for (const probe of [linkedTitle, linkedPrivate, otherTitle, otherPrivate, linkedExcerpt]) {
    assert.deepEqual(await mcpB.call('session_search', { query: probe }), [], `session_search leaked ${probe}`)
  }
  assert.deepEqual(resumeAfterApprove.sessions, [])
  for (const secret of [linkedTitle, linkedPrivate, otherTitle, otherPrivate]) {
    assert.ok(!resumeAfterApprove.markdown.includes(secret), `resume markdown leaked ${secret}`)
    assert.ok(!resumeAfterApprove.prompt.includes(secret), `resume prompt leaked ${secret}`)
  }

  // 4. Core cross-process auto-sync check: separate A MCP writes directly to A's DB without Web notify or manual sync.
  const mcpA = spawnMcp(nodeA.dbPath, cleanups)
  await mcpA.init()
  assert.notEqual(mcpA.pid, process.pid)
  assert.notEqual(mcpA.pid, bPid)

  const addStartedAt = performance.now()
  const addedOnA = await mcpA.call('memory_add', {
    project_id: 'proj-chain',
    title: '跨进程自动新增',
    content: '默认端口 8080 仅监听回环',
    topic_key: 'server.port',
    category: 'workflow',
  })
  const { value: addedOnB, elapsedMs: autoAddPollMs } = await waitFor(async () => {
    const rows = await mcpB.call('memory_search', { query: '跨进程自动新增' })
    return rows.find(row => row.id === addedOnA.id) || null
  }, { label: 'auto-synced memory_add on persistent B MCP' })
  const autoAddMs = Math.round(performance.now() - addStartedAt)
  assert.equal(mcpB.pid, bPid)
  assert.equal(mcpB.child.exitCode, null)
  assert.equal(addedOnB.content, '默认端口 8080 仅监听回环')
  assert.equal(addedOnB.rev_count, 1)

  const updateStartedAt = performance.now()
  const updatedOnA = await mcpA.call('memory_update', {
    id: addedOnA.id,
    expected_rev_id: addedOnA.current_rev_id,
    content: '默认端口 9090 仅监听回环',
    reason: '避开本地冲突',
  })
  const { value: updatedOnB, elapsedMs: autoUpdatePollMs } = await waitFor(async () => {
    const rows = await mcpB.call('memory_search', { query: '跨进程自动新增' })
    return rows.find(row => row.id === addedOnA.id && row.current_rev_id === updatedOnA.current_rev_id) || null
  }, { label: 'auto-synced memory_update on persistent B MCP' })
  const autoUpdateMs = Math.round(performance.now() - updateStartedAt)
  assert.equal(mcpB.pid, bPid)
  assert.equal(mcpB.child.exitCode, null)
  assert.equal(updatedOnB.content, '默认端口 9090 仅监听回环')
  assert.equal(updatedOnB.rev_count, 2)

  const resumeAfterUpdate = await mcpB.call('project_resume_pack', { project_id: 'proj-chain' })
  assert.ok(resumeAfterUpdate.workflows.some(m => m.id === addedOnA.id && m.content.includes('9090')))

  // 5. Bidirectional auto-sync: B MCP writes a new memory -> periodic sync carries it back to A MCP.
  const reverseStartedAt = performance.now()
  const reverseAddedOnB = await mcpB.call('memory_add', {
    project_id: 'proj-chain',
    title: 'B端回流规范',
    content: '默认日志保留 7 天',
    topic_key: 'log.retention',
    category: 'task',
  })
  const { value: reverseOnA } = await waitFor(async () => {
    const rows = await mcpA.call('memory_search', { query: 'B端回流规范' })
    return rows.find(row => row.id === reverseAddedOnB.id) || null
  }, { label: 'auto-synced reverse memory_add on A MCP' })
  const reverseAutoMs = Math.round(performance.now() - reverseStartedAt)
  assert.equal(reverseOnA.content, '默认日志保留 7 天')

  // 6a. Concurrent fork conflict on the same memory ID across A and B.
  await nodeA.api('POST', '/api/peers', { action: 'disable' })
  await nodeB.api('POST', '/api/peers', { action: 'disable' })
  const sharedRev = updatedOnB.current_rev_id
  await mcpA.call('memory_update', {
    id: addedOnA.id,
    expected_rev_id: sharedRev,
    content: '默认端口 9101 来自 A',
    reason: 'A 端调整',
  })
  await mcpB.call('memory_update', {
    id: addedOnA.id,
    expected_rev_id: sharedRev,
    content: '默认端口 9202 来自 B',
    reason: 'B 端调整',
  })
  // Re-enable listener on B first, then trigger sync from A to merge both divergent branches.
  await nodeB.api('POST', '/api/peers', { action: 'sync' })
  await nodeA.api('POST', '/api/peers', { action: 'sync' })

  const { value: forkOnB } = await waitFor(async () => {
    const conflicts = await mcpB.call('memory_conflicts', { project_id: 'proj-chain', status: 'open' })
    return conflicts.find(c => c.memory_a_id === addedOnA.id && c.memory_b_id === addedOnA.id) || null
  }, { label: 'fork conflict on B MCP' })
  const { value: forkOnA } = await waitFor(async () => {
    const conflicts = await mcpA.call('memory_conflicts', { project_id: 'proj-chain', status: 'open' })
    return conflicts.find(c => c.memory_a_id === addedOnA.id && c.memory_b_id === addedOnA.id) || null
  }, { label: 'fork conflict on A MCP' })
  assert.equal(forkOnB.id, forkOnA.id)
  assert.match(forkOnB.reason, /分叉/)

  const resumeDuringConflict = await mcpB.call('project_resume_pack', { project_id: 'proj-chain' })
  assert.ok(resumeDuringConflict.conflicts.some(c => c.id === forkOnB.id))
  assert.ok(!resumeDuringConflict.workflows.some(m => m.id === addedOnA.id))
  assert.ok(resumeDuringConflict.next_steps.some(step => step.includes('冲突')))

  // Resolve fork conflict on A Web and confirm B persistent MCP converges.
  await nodeA.api('POST', `/api/conflicts/${forkOnA.id}`, {
    action: 'merge',
    title: '跨进程自动新增',
    content: '统一端口 9300 仅监听回环',
    reason: '双方核对后统一',
  })
  const { value: mergedOnB } = await waitFor(async () => {
    const conflicts = await mcpB.call('memory_conflicts', { project_id: 'proj-chain', status: 'open' })
    if (conflicts.some(c => c.id === forkOnB.id)) return null
    const rows = await mcpB.call('memory_search', { query: '跨进程自动新增' })
    return rows.find(row => row.id === addedOnA.id && row.content === '统一端口 9300 仅监听回环') || null
  }, { label: 'resolved fork conflict on B MCP' })
  assert.equal(mergedOnB.content, '统一端口 9300 仅监听回环')

  // 6b. Same-topic numeric contradiction created on B flows to A and opens conflict on both sides.
  const contradictingOnB = await mcpB.call('memory_add', {
    project_id: 'proj-chain',
    title: '日志保留矛盾项',
    content: '默认日志保留 30 天',
    topic_key: 'log.retention',
    category: 'task',
  })
  const { value: topicConflictA } = await waitFor(async () => {
    const conflicts = await mcpA.call('memory_conflicts', { project_id: 'proj-chain', status: 'open' })
    return conflicts.find(c =>
      c.topic_key === 'log.retention' &&
      [c.memory_a_id, c.memory_b_id].includes(reverseAddedOnB.id) &&
      [c.memory_a_id, c.memory_b_id].includes(contradictingOnB.id)
    ) || null
  }, { label: 'topic contradiction conflict on A MCP' })
  assert.match(topicConflictA.reason, /数值不同/)
  const { value: topicConflictB } = await waitFor(async () => {
    const conflicts = await mcpB.call('memory_conflicts', { project_id: 'proj-chain', status: 'open' })
    return conflicts.find(c => c.id === topicConflictA.id) || null
  }, { label: 'topic contradiction conflict on B MCP' })
  assert.equal(topicConflictB.id, topicConflictA.id)

  // Final invariants: persistent B MCP never restarted, zero raw sessions/messages on B, empty stderr.
  assert.equal(mcpB.pid, bPid)
  assert.equal(mcpB.child.exitCode, null)
  assert.equal(mcpA.child.exitCode, null)
  assert.equal(mcpA.stderr, '')
  assert.equal(mcpB.stderr, '')
  assert.equal(nodeB.db.prepare('SELECT count(*) n FROM sessions').get().n, 0)
  assert.equal(nodeB.db.prepare('SELECT count(*) n FROM messages').get().n, 0)

  console.log(
    `peer-mcp intervalMs=${TEST_SYNC_INTERVAL_MS} candidateSyncMs=${candidateSyncMs} ` +
    `approveSyncMs=${approveSyncMs} autoAddMs=${autoAddMs}(poll=${autoAddPollMs}) ` +
    `autoUpdateMs=${autoUpdateMs}(poll=${autoUpdatePollMs}) reverseAutoMs=${reverseAutoMs}`
  )
})
