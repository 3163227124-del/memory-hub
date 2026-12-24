import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { DatabaseSync } from 'node:sqlite'
import { openDb } from '../server/db.js'
import { createVersioning } from '../server/versioning.mjs'
import { createContinuity } from '../server/continuity.mjs'
import { extract, extractSessionMessages } from '../server/extract.js'
import { syncSources } from '../server/import.mjs'

function sandbox(t) {
  const dir = mkdtempSync(join(tmpdir(), 'mh-continuity-'))
  const codexDir = join(dir, 'codex')
  const mdDir = join(dir, 'alma-md')
  mkdirSync(codexDir, { recursive: true })
  mkdirSync(mdDir, { recursive: true })
  const dbPath = join(dir, 'hub.db')
  const cleanups = []
  t.after(async () => {
    for (const fn of cleanups.reverse()) await fn()
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  })
  return { dir, codexDir, mdDir, dbPath, paths: { codex: codexDir, 'alma-md': mdDir }, defer: fn => cleanups.push(fn) }
}

function writeCodex(codexDir, name, id, cwd, messages) {
  const lines = [
    JSON.stringify({ type: 'session_meta', timestamp: '2026-12-24T00:00:00.000Z', payload: { id, cwd } }),
    ...messages.map((text, idx) => JSON.stringify({
      type: 'event_msg',
      timestamp: new Date(Date.parse('2026-12-24T00:00:01.000Z') + idx * 1000).toISOString(),
      payload: { type: idx % 2 === 0 ? 'user_message' : 'agent_message', message: text },
    })),
  ]
  writeFileSync(join(codexDir, `rollout-${name}.jsonl`), lines.join('\n') + '\n', 'utf8')
}

test('默认关闭时不读取来源、不写日志，校验显式选源与空闲分钟数', async t => {
  const { dbPath, paths, defer } = sandbox(t)
  writeCodex(paths.codex, 'initial', 'sess-1', 'C:/demo/proj', ['决定使用本地离线优先架构'])
  const db = openDb(dbPath)
  const c = createContinuity({ db, paths, service: createVersioning(db), pollMs: 50, debounceMs: 20 })
  let closed = false
  defer(async () => { await c.stop(); if (!closed) { closed = true; db.close() } })

  await c.start()
  await delay(120)
  assert.equal(c.status().enabled, false)
  assert.equal(c.status().lastScanAt, null)
  assert.equal(db.prepare('SELECT count(*) n FROM source_sync_runs').get().n, 0)
  await assert.rejects(() => c.configure({ enabled: true, sources: [], idleMinutes: 15 }))
  await assert.rejects(() => c.configure({ enabled: true, sources: ['unknown'], idleMinutes: 15 }))
  await assert.rejects(() => c.configure({ enabled: true, sources: ['codex'], idleMinutes: 0 }))
  await assert.rejects(() => c.run({ action: 'scan' }), { statusCode: 409 })
})

test('首次启用不洪泛历史，增量变化生成可追溯候选，空闲自动整理且跨阶段突破旧4条上限', async t => {
  const { dbPath, paths, defer } = sandbox(t)
  const msgs = Array.from({ length: 6 }, (_, i) => `决定采用阶段方案 ${i} 号`)
  writeCodex(paths.codex, 'stage', 'sess-stage', 'C:/demo/stage', msgs)

  let nowMs = Date.parse('2026-12-24T01:00:00.000Z')
  const clock = () => nowMs
  const db = openDb(dbPath)
  const service = createVersioning(db)
  let notified = 0
  const c = createContinuity({ db, paths, service, pollMs: 60_000, debounceMs: 60_000, clock, onChange: () => { notified++ } })
  let closed = false
  defer(async () => { await c.stop(); if (!closed) { closed = true; db.close() } })

  await c.start()
  const revBeforeEnable = c.status().revision
  await c.configure({ enabled: true, sources: ['codex'], idleMinutes: 15 })
  assert.equal(c.status().enabled, true)
  assert.equal(c.status().pendingSessions, 0)
  assert.ok(c.status().revision > revBeforeEnable)
  assert.equal(db.prepare('SELECT count(*) n FROM memories').get().n, 0)
  const runsAfterBaseline = db.prepare('SELECT count(*) n FROM source_sync_runs').get().n
  assert.equal(runsAfterBaseline, 1)

  // Idle polling with no file changes must NOT touch source_sync_runs.
  const runsBeforeStage = db.prepare('SELECT count(*) n FROM source_sync_runs').get().n
  assert.equal(runsBeforeStage, 1)
  await delay(120)
  assert.equal(db.prepare('SELECT count(*) n FROM source_sync_runs').get().n, runsBeforeStage)

  // Stage 1: append 4 new decision messages.
  const stage1 = [...msgs, ...Array.from({ length: 4 }, (_, i) => `验证通过：阶段一流程 ${i}`)]
  writeCodex(paths.codex, 'stage', 'sess-stage', 'C:/demo/stage', stage1)
  const scan1 = await c.run({ action: 'scan' })
  assert.equal(scan1.changed, 1)
  assert.equal(c.status().pendingSessions, 1)
  const runsAfter1 = db.prepare('SELECT count(*) n FROM source_sync_runs').get().n
  assert.equal(runsAfter1, runsBeforeStage + 1)

  // Manual organize produces traceable candidates only, never auto-approved.
  const org1 = await c.run({ action: 'organize' })
  assert.equal(org1.added, 4)
  assert.equal(c.status().pendingSessions, 0)
  assert.equal(notified, 1)
  const created1 = db.prepare('SELECT status, origin_flag, source_session_id, source_message_id FROM memories').all()
  assert.equal(created1.length, 4)
  assert.ok(created1.every(m => m.status === 'candidate' && m.origin_flag === 'heuristic' && m.source_session_id === 'codex:sess-stage' && m.source_message_id))

  // Reject one and re-run organize: must be idempotent.
  service.action(db.prepare('SELECT id FROM memories LIMIT 1').get().id, 'reject', { reason: '测试拒绝' })
  assert.equal((await c.run({ action: 'organize' })).added, 0)
  assert.equal(db.prepare('SELECT count(*) n FROM memories').get().n, 4)

  // Stage 2: append 2 more messages to the SAME session (past the old 4-per-session cap!).
  const stage2 = [...stage1, '踩坑：阶段二发现缓存失效', '下一步：阶段二补充回归检查']
  writeCodex(paths.codex, 'stage', 'sess-stage', 'C:/demo/stage', stage2)
  await c.run({ action: 'scan' })
  assert.equal(c.status().pendingSessions, 1)

  // Simulate idle elapsing past 15 minutes and restart catch-up.
  await c.stop()
  closed = true
  db.close()

  nowMs += 16 * 60_000
  const db2 = openDb(dbPath)
  const c2 = createContinuity({ db: db2, paths, service: createVersioning(db2), pollMs: 60_000, debounceMs: 20, clock })
  defer(async () => { await c2.stop(); db2.close() })
  await c2.start()

  assert.equal(c2.status().pendingSessions, 0)
  assert.equal(c2.status().addedCandidates, 6)
  assert.equal(db2.prepare('SELECT count(*) n FROM memories').get().n, 6)
  const contents = db2.prepare('SELECT content FROM memories').all().map(r => r.content)
  assert.ok(contents.includes('踩坑：阶段二发现缓存失效'))
  assert.ok(contents.includes('下一步：阶段二补充回归检查'))

  // Pause stops scanning and rejects manual run.
  await c2.configure({ enabled: false, sources: ['codex'], idleMinutes: 15 })
  assert.equal(c2.status().enabled, false)
  await assert.rejects(() => c2.run({ action: 'scan' }), { statusCode: 409 })
})

test('未入库多文件历史仅对授权源建基线，首次增量只提取新增消息', async t => {
  const { dbPath, paths, defer } = sandbox(t)
  writeCodex(paths.codex, 'old1', 'old-1', 'C:/demo/old', ['决定采用历史旧方案 A', '决定采用历史旧方案 B'])
  writeCodex(paths.codex, 'old2', 'old-2', 'C:/demo/old', ['决定采用历史旧方案 C'])
  writeFileSync(join(paths['alma-md'], 'MEMORY.md'), '我习惯默认使用未授权源\n', 'utf8')

  const db = openDb(dbPath)
  const c = createContinuity({ db, paths, service: createVersioning(db), pollMs: 60_000, debounceMs: 60_000 })
  defer(async () => { await c.stop(); db.close() })

  await c.start()
  await c.configure({ enabled: true, sources: ['codex'], idleMinutes: 15 })
  assert.equal(db.prepare('SELECT count(*) n FROM memories').get().n, 0)
  assert.equal(db.prepare("SELECT count(*) n FROM sessions WHERE source='alma-md'").get().n, 0)
  assert.equal(db.prepare("SELECT count(*) n FROM source_sync_runs WHERE source='alma-md'").get().n, 0)

  writeCodex(paths.codex, 'old1', 'old-1', 'C:/demo/old', ['决定采用历史旧方案 A', '决定采用历史旧方案 B', '验证通过：新增一条记录'])
  const scan = await c.run({ action: 'scan' })
  assert.equal(scan.changed, 1)
  const org = await c.run({ action: 'organize' })
  assert.equal(org.added, 1)
  assert.deepEqual(
    db.prepare('SELECT content FROM memories').all().map(r => r.content),
    ['验证通过：新增一条记录']
  )
})

test('超过200条增量消息和超过4条有效信息不截断，手动导入与 extract 默认语义保持兼容', async t => {
  const { dbPath, paths, defer } = sandbox(t)
  const oldMsgs = ['决定采用基线旧结论 一', '决定采用基线旧结论 二']
  writeCodex(paths.codex, 'bulk', 'sess-bulk', 'C:/demo/bulk', oldMsgs)

  const db = openDb(dbPath)
  const service = createVersioning(db)
  const c = createContinuity({ db, paths, service, pollMs: 60_000, debounceMs: 60_000 })
  defer(async () => { await c.stop(); db.close() })

  await c.start()
  await c.configure({ enabled: true, sources: ['codex'], idleMinutes: 15 })

  // Append 240 new messages including 12 meaningful messages spanning index 0 through 220.
  const expected = []
  const burst = Array.from({ length: 240 }, (_, i) => {
    if (i % 20 === 0) {
      const line = `决定采用关键方案编号 ${i}`
      expected.push(line)
      return line
    }
    return `普通填充记录 ${i}`
  })
  writeCodex(paths.codex, 'bulk', 'sess-bulk', 'C:/demo/bulk', [...oldMsgs, ...burst])
  const scan1 = await c.run({ action: 'scan' })
  assert.equal(scan1.changed, 1)

  const stateRow = JSON.parse(db.prepare("SELECT value_json FROM sync_settings WHERE key='continuity'").get().value_json)
  const cursor = stateRow.cursors['codex:sess-bulk']
  assert.equal(cursor.pendingOverflow, true)
  assert.equal(cursor.pendingMessageIds.length, 0)
  assert.equal(cursor.pendingCount, 240)
  const overflow1 = JSON.parse(db.prepare("SELECT value_json FROM sync_settings WHERE key='continuity:pending:codex:sess-bulk'").get().value_json)
  assert.equal(overflow1.length, 240)

  // Append 2 more messages before organize: must keep all 242 pending IDs.
  const tail = ['验证通过：尾部追加一', '踩坑：尾部追加二']
  expected.push(...tail)
  writeCodex(paths.codex, 'bulk', 'sess-bulk', 'C:/demo/bulk', [...oldMsgs, ...burst, ...tail])
  await c.run({ action: 'scan' })
  const overflow2 = JSON.parse(db.prepare("SELECT value_json FROM sync_settings WHERE key='continuity:pending:codex:sess-bulk'").get().value_json)
  assert.equal(overflow2.length, 242)

  const org = await c.run({ action: 'organize' })
  assert.equal(org.added, expected.length)
  assert.equal(c.status().pendingSessions, 0)
  assert.equal(db.prepare("SELECT count(*) n FROM sync_settings WHERE key='continuity:pending:codex:sess-bulk'").get().n, 0)
  const actual = db.prepare('SELECT content FROM memories').all().map(r => r.content).sort()
  assert.deepEqual(actual, [...expected].sort())

  // Direct extractSessionMessages without max extracts all >4 messages, while explicit max still caps.
  const manualDb = openDb(join(paths.codex, '..', 'manual.db'))
  defer(() => manualDb.close())
  const directDir = join(paths.codex, '..', 'direct')
  mkdirSync(directDir, { recursive: true })
  writeCodex(directDir, 'direct', 'sess-direct', 'C:/demo/direct', Array.from({ length: 12 }, (_, i) => `决定采用直接提取 ${i}`))
  await syncSources(manualDb, { paths: { codex: directDir }, selected: ['codex'] })
  const directService = createVersioning(manualDb)
  assert.equal(extractSessionMessages(manualDb, { sessionId: 'codex:sess-direct', service: directService, max: 3 }).added, 3)
  assert.equal(extractSessionMessages(manualDb, { sessionId: 'codex:sess-direct', service: directService }).added, 3)
  const capDb = openDb(join(paths.codex, '..', 'cap.db'))
  defer(() => capDb.close())
  await syncSources(capDb, { paths: { codex: directDir }, selected: ['codex'] })
  assert.equal(extract(capDb, { source: 'codex', service: createVersioning(capDb) }).added, 4)
})

test('未完成基线的中断重启仍先建立基线且不洪泛历史', async t => {
  const { dbPath, paths, defer } = sandbox(t)
  writeCodex(paths.codex, 'retry', 'sess-retry', 'C:/demo/retry', ['决定采用中断前历史 一', '决定采用中断前历史 二'])
  const db = openDb(dbPath)
  db.prepare(`INSERT INTO sync_settings(key,value_json,updated_at) VALUES('continuity',?,?)`)
    .run(JSON.stringify({
      enabled: true,
      sources: ['codex'],
      idleMinutes: 15,
      baselinedSources: [],
      fileMarks: {},
      cursors: {},
      revision: 1,
    }), '2026-12-24T00:00:00.000Z')
  const c = createContinuity({ db, paths, service: createVersioning(db), pollMs: 60_000, debounceMs: 60_000 })
  defer(async () => { await c.stop(); db.close() })

  await c.start()
  assert.equal(c.status().pendingSessions, 0)
  assert.equal(db.prepare('SELECT count(*) n FROM memories').get().n, 0)

  writeCodex(paths.codex, 'retry', 'sess-retry', 'C:/demo/retry', ['决定采用中断前历史 一', '决定采用中断前历史 二', '验证通过：基线恢复后新增'])
  await c.run({ action: 'scan' })
  assert.equal((await c.run({ action: 'organize' })).added, 1)
  assert.deepEqual(db.prepare('SELECT content FROM memories').all().map(r => r.content), ['验证通过：基线恢复后新增'])
})

test('fs.watch 自动触发增量扫描且不与手动扫描竞态', async t => {
  const { dbPath, paths, defer } = sandbox(t)
  writeCodex(paths.codex, 'watch', 'sess-watch', 'C:/demo/watch', ['决定采用监听基线方案'])
  const db = openDb(dbPath)
  const c = createContinuity({ db, paths, service: createVersioning(db), pollMs: 60_000, debounceMs: 30 })
  defer(async () => { await c.stop(); db.close() })

  await c.start()
  await c.configure({ enabled: true, sources: ['codex'], idleMinutes: 15 })
  assert.equal(c.status().pendingSessions, 0)

  writeCodex(paths.codex, 'watch', 'sess-watch', 'C:/demo/watch', ['决定采用监听基线方案', '验证通过：监听自动捕获'])
  const deadline = Date.now() + 5000
  while (Date.now() < deadline && c.status().pendingSessions < 1) {
    await delay(25)
  }
  assert.equal(c.status().pendingSessions, 1)
  assert.equal((await c.run({ action: 'organize' })).added, 1)
  assert.deepEqual(db.prepare('SELECT content FROM memories').all().map(r => r.content), ['验证通过：监听自动捕获'])
})

test('自动检查只解析变化的 Codex 文件，继续聊天会推迟整理，空闲后自动生成一次候选', async t => {
  const { dbPath, paths, defer } = sandbox(t)
  const db = openDb(dbPath)
  let stamp = Date.parse('2026-12-25T00:00:00Z')
  const c = createContinuity({db, paths, service:createVersioning(db), pollMs:50, debounceMs:15, clock:()=>stamp})
  defer(async () => { await c.stop(); db.close() })
  const write = messages => writeCodex(paths.codex, 'active', 'active', 'C:/demo', ['基线', ...messages])
  write([])
  writeCodex(paths.codex, 'old', 'old', 'C:/demo', ['历史会话'])
  const config = { enabled:true, sources:['codex'], idleMinutes:15 }
  await c.start()
  await c.configure(config)
  const scans = () => db.prepare('SELECT scanned FROM source_sync_runs ORDER BY id').all().map(r=>r.scanned)
  assert.deepEqual(scans(), [2])
  assert.equal(c.status().nextOrganizeAt, null)
  async function until(ready) {
    const deadline = Date.now()+4000
    while (!ready() && Date.now()<deadline) await delay(25)
    assert.ok(ready(),JSON.stringify({status:c.status(),scans:scans()}))
  }
  write(['验证通过：小步导入'])
  await until(()=>c.status().pendingSessions === 1)
  assert.equal(c.status().nextOrganizeAt,'2026-12-25T00:15:00.000Z')
  stamp += 10*60000
  write(['验证通过：小步导入','下一步：复查项目设置'])
  await until(()=>c.status().nextOrganizeAt === '2026-12-25T00:25:00.000Z')
  assert.deepEqual(scans(), [2,1,1])
  stamp += 6*60000
  await until(()=>c.status().lastCheckedAt === new Date(stamp).toISOString())
  assert.equal(c.status().addedCandidates,0)
  stamp += 10*60000
  await until(()=>c.status().pendingSessions === 0)
  assert.equal(c.status().addedCandidates,2)
  assert.equal(c.status().nextOrganizeAt,null)
  await c.run({action:'scan'})
  assert.deepEqual(scans(), [2,1,1,2])
  assert.equal(c.status().addedCandidates,2)
})

test('空闲轮询在无文件变化时不新增 source_sync_runs 记录', async t => {
  const { dbPath, paths, defer } = sandbox(t)
  writeCodex(paths.codex, 'idle', 'sess-idle', 'C:/demo/idle', ['决定采用空闲基线方案'])
  const db = openDb(dbPath)
  const c = createContinuity({ db, paths, service: createVersioning(db), pollMs: 35, debounceMs: 60_000 })
  defer(async () => { await c.stop(); db.close() })

  await c.start()
  await c.configure({ enabled: true, sources: ['codex'], idleMinutes: 15 })
  const afterBaseline = db.prepare('SELECT count(*) n FROM source_sync_runs').get().n
  assert.equal(afterBaseline, 1)
  await delay(160)
  assert.equal(db.prepare('SELECT count(*) n FROM source_sync_runs').get().n, afterBaseline)
  assert.equal(c.status().pendingSessions, 0)
})

test('重启捕获停机期间的 WAL 变化且不改动源 SQLite 文件', async t => {
  const { dir, dbPath, defer } = sandbox(t)
  const orcaFile = join(dir, 'orca.db')
  const orca = new DatabaseSync(orcaFile)
  orca.exec(`PRAGMA journal_mode=WAL;
    CREATE TABLE agent_session_records(session_id,record_json);
    CREATE TABLE journal_items(session_id,ordinal,hidden,kind,message_role,prompt,assistant_prose,payload_json);
    INSERT INTO agent_session_records VALUES('s1','{"sessionId":"s1","createdAt":1735689600000}');
    INSERT INTO journal_items VALUES('s1',1,0,'message','user',1,0,'{"body":{"blocks":[{"type":"text","text":"决定采用旧记录方案"}]}}');`)
  orca.close()

  const paths = { orca: orcaFile }
  const db = openDb(dbPath)
  const c = createContinuity({ db, paths, service: createVersioning(db), pollMs: 60_000, debounceMs: 20 })
  await c.start()
  await c.configure({ enabled: true, sources: ['orca'], idleMinutes: 15 })
  await c.stop()
  db.close()

  // Keep writer open so SQLite keeps the uncheckpointed -wal file on disk during read.
  const writer = new DatabaseSync(orcaFile)
  defer(() => writer.close())
  writer.exec(`PRAGMA wal_autocheckpoint=0;
    INSERT INTO journal_items VALUES('s1',2,0,'message','assistant',0,1,'{"body":{"blocks":[{"type":"text","text":"验证通过：停机后增量捕获"}]}}');`)

  const before = [orcaFile, orcaFile + '-wal'].map(f => ({ bytes: readFileSync(f), mtime: statSync(f, { bigint: true }).mtimeNs }))

  const db2 = openDb(dbPath)
  const c2 = createContinuity({ db: db2, paths, service: createVersioning(db2), pollMs: 60_000, debounceMs: 20 })
  defer(async () => { await c2.stop(); db2.close() })
  await c2.start()

  assert.equal(c2.status().pendingSessions, 1)
  const org = await c2.run({ action: 'organize' })
  assert.equal(org.added, 1)
  assert.equal(db2.prepare('SELECT content FROM memories').get().content, '验证通过：停机后增量捕获')

  const after = [orcaFile, orcaFile + '-wal'].map(f => ({ bytes: readFileSync(f), mtime: statSync(f, { bigint: true }).mtimeNs }))
  assert.deepEqual(after, before)
})

test('onStage 同事务回滚、按授权源过滤、暂停不投递且仅在符合空闲或立即整理时调用一次', async t => {
  const { dir, dbPath, paths, defer } = sandbox(t)
  const orcaFile = join(dir, 'orca.db')
  const orca = new DatabaseSync(orcaFile)
  orca.exec(`PRAGMA journal_mode=WAL;
    CREATE TABLE agent_session_records(session_id,record_json);
    CREATE TABLE journal_items(session_id,ordinal,hidden,kind,message_role,prompt,assistant_prose,payload_json);
    INSERT INTO agent_session_records VALUES('s-orca','{"sessionId":"s-orca","createdAt":1735689600000}');
    INSERT INTO journal_items VALUES('s-orca',1,0,'message','user',1,0,'{"body":{"blocks":[{"type":"text","text":"初始记录"}]}}');`)
  orca.close()
  const allPaths = { ...paths, orca: orcaFile }
  writeCodex(paths.codex, 'a', 'sess-a', 'C:/demo/a', ['初始基线'])
  writeCodex(paths.codex, 'b', 'sess-b', 'C:/demo/b', ['初始基线'])
  writeCodex(paths.codex, 'c', 'sess-c', 'C:/demo/c', ['初始基线'])

  let nowMs = Date.parse('2026-12-24T02:00:00.000Z')
  const clock = () => nowMs
  const db = openDb(dbPath)
  db.exec('CREATE TABLE staged_ids (session_id TEXT NOT NULL, message_id TEXT NOT NULL)')
  const insertStaged = db.prepare('INSERT INTO staged_ids(session_id, message_id) VALUES(?, ?)')
  const calls = []
  let failTarget = 'codex:sess-b'
  const onStage = ({ sessionId, messageIds }) => {
    calls.push({ sessionId, count: messageIds.length })
    for (const id of messageIds) insertStaged.run(sessionId, id)
    if (sessionId === failTarget) throw new Error('stage failed')
  }
  const c = createContinuity({ db, paths: allPaths, service: createVersioning(db), pollMs: 60_000, debounceMs: 60_000, clock, onStage })
  defer(async () => { await c.stop(); db.close() })

  await c.start()
  await c.configure({ enabled: true, sources: ['codex', 'orca'], idleMinutes: 15 })
  assert.equal(calls.length, 0)

  // Add one candidate-producing change in A & B, one non-candidate change in C, and one change in orca.
  writeCodex(paths.codex, 'a', 'sess-a', 'C:/demo/a', ['初始基线', '验证通过：阶段 A'])
  writeCodex(paths.codex, 'b', 'sess-b', 'C:/demo/b', ['初始基线', '验证通过：阶段 B'])
  writeCodex(paths.codex, 'c', 'sess-c', 'C:/demo/c', ['初始基线', '普通闲聊'])
  const writer = new DatabaseSync(orcaFile)
  defer(() => writer.close())
  writer.exec(`INSERT INTO journal_items VALUES('s-orca',2,0,'message','user',1,0,'{"body":{"blocks":[{"type":"text","text":"决定采用 Orca 方案"}]}}');`)
  await c.run({ action: 'scan' })
  assert.equal(c.status().pendingSessions, 4)

  // Remove orca from authorized sources; B still fails so A and C commit while B rolls back.
  await c.configure({ enabled: true, sources: ['codex'], idleMinutes: 15 })
  assert.equal(c.status().pendingSessions, 3)
  await assert.rejects(() => c.run({ action: 'organize' }), /stage failed/)

  assert.deepEqual(calls.map(x => x.sessionId), ['codex:sess-a', 'codex:sess-b', 'codex:sess-c'])
  assert.deepEqual(db.prepare('SELECT content FROM memories').all().map(r => r.content), ['验证通过：阶段 A'])
  assert.deepEqual(db.prepare('SELECT DISTINCT session_id FROM staged_ids ORDER BY session_id').all().map(r => r.session_id), ['codex:sess-a', 'codex:sess-c'])
  assert.equal(c.status().pendingSessions, 1)

  // Pause while B is still pending: organize rejects and restart does not call onStage.
  calls.length = 0
  failTarget = null
  await c.configure({ enabled: false, sources: ['codex'], idleMinutes: 15 })
  await assert.rejects(() => c.run({ action: 'organize' }), { statusCode: 409 })
  assert.equal(calls.length, 0)
  await c.start()
  assert.equal(calls.length, 0)

  // Re-enable before idle elapses: poll does not call onStage; after idle elapses only B is delivered once.
  await c.configure({ enabled: true, sources: ['codex'], idleMinutes: 15 })
  nowMs += 60_000
  await c.start()
  assert.equal(calls.length, 0)
  nowMs += 16 * 60_000
  await c.start()
  assert.deepEqual(calls.map(x => x.sessionId), ['codex:sess-b'])
  assert.equal(c.status().pendingSessions, 0)
  assert.equal((await c.run({ action: 'organize' })).processed, 0)
  assert.equal(calls.length, 1)
  assert.deepEqual(db.prepare('SELECT content FROM memories ORDER BY content').all().map(r => r.content), ['验证通过：阶段 A', '验证通过：阶段 B'])
  assert.equal(db.prepare("SELECT count(*) n FROM staged_ids WHERE session_id='orca:s-orca'").get().n, 0)
})
