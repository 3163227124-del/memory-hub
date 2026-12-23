import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import test from 'node:test'
import { openDb } from '../server/db.js'
import { assignProject, listProjects, moveSession, saveProject } from '../server/projects.js'
import { createVersioning } from '../server/versioning.mjs'
import { validateBundle } from '../server/peer-bundle.mjs'
import { formatMoveReason } from '../server/history/store.mjs'

function makeDevice(t, name = 'DEV') {
  const db = openDb(':memory:')
  t.after(() => db.close())
  const v = createVersioning(db)
  const seedSession = (id, projectId, title = 'session', cwd = null, deviceName = name) => {
    db.prepare(`INSERT INTO sessions(id,source,external_id,project_id,title,cwd,device_name,message_count,content_hash,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?)`).run(id, 'codex', id, projectId, title, cwd, deviceName, 0, 'h-' + id, '2026-12-24T00:00:00.000Z')
  }
  return { db, v, seedSession }
}

function snapshotTables(db) {
  const tables = ['projects', 'memories', 'memory_revisions', 'revision_details', 'memory_conflicts', 'sync_snapshots', 'sync_settings']
  return tables.map(table => db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all())
}

function exportVerified(dev) {
  const bundle = dev.v.exportBundle()
  validateBundle(bundle)
  return JSON.parse(JSON.stringify(bundle))
}

function sync(target, bundle) {
  const json = JSON.stringify(bundle)
  const before = snapshotTables(target.db)
  const preview = target.v.importBundle(JSON.parse(json), { preview: true })
  assert.deepEqual(snapshotTables(target.db), before, 'preview mutated database')
  const applied = target.v.importBundle(JSON.parse(json), { preview: false })
  assert.deepEqual(applied, preview, 'preview mismatch')
  assert.deepEqual(target.db.prepare('PRAGMA foreign_key_check').all(), [])
  return applied
}

function replay(target, bundle) {
  const before = ['projects', 'memories', 'memory_revisions', 'memory_conflicts', 'sync_settings']
    .map(table => target.db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all())
  const result = sync(target, bundle)
  assert.equal(result.added, 0)
  assert.equal(result.updated, 0)
  assert.equal(result.conflicts, 0)
  const after = ['projects', 'memories', 'memory_revisions', 'memory_conflicts', 'sync_settings']
    .map(table => target.db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all())
  assert.deepEqual(after, before, 'replay mutated domain state')
  return result
}

test('移动包含已同步候选记忆的会话后可双向同步、往返移动并拒绝回放污染', t => {
  const a = makeDevice(t, 'A')
  const b = makeDevice(t, 'B')
  const p1 = saveProject(a.db, { name: 'Alpha' })
  const p2 = saveProject(a.db, { name: 'Beta' })
  a.seedSession('codex:s1', p1.id)
  const cand = a.v.create({
    project_id: p1.id, title: '候选结论', content: '默认使用 pnpm',
    category: 'workflow', status: 'candidate', source_session_id: 'codex:s1',
  })
  const active = a.v.create({
    project_id: p1.id, title: '正式结论', content: '保留在原项目',
    category: 'project', status: 'active', source_session_id: 'codex:s1',
  })
  const global = a.v.create({
    project_id: null, title: '全局偏好', content: '使用中文回复',
    category: 'personal', status: 'candidate', source_session_id: 'codex:s1',
  })

  const initial = exportVerified(a)
  assert.equal(sync(b, initial).added, 3)

  moveSession(a.db, 'codex:s1', p2.id)
  const movedOnA = a.db.prepare('SELECT * FROM memories WHERE id=?').get(cand.id)
  assert.equal(movedOnA.project_id, p2.id)
  assert.equal(movedOnA.rev_count, 2)
  assert.equal(a.v.revisions(cand.id)[0].action, 'move')
  assert.equal(a.db.prepare('SELECT * FROM memories WHERE id=?').get(active.id).project_id, p1.id)
  assert.equal(a.db.prepare('SELECT * FROM memories WHERE id=?').get(global.id).project_id, null)

  // Stale B bundle must not fail or revert A.
  assert.equal(sync(a, exportVerified(b)).skipped, 3)
  assert.equal(a.db.prepare('SELECT * FROM memories WHERE id=?').get(cand.id).project_id, p2.id)

  // B fast-forwards candidate to Beta.
  const afterMove = exportVerified(a)
  const res = sync(b, afterMove)
  assert.equal(res.updated, 1)
  assert.equal(res.skipped, 2)
  assert.equal(res.conflicts, 0)
  assert.equal(b.db.prepare('SELECT * FROM memories WHERE id=?').get(cand.id).project_id, p2.id)
  assert.equal(b.db.prepare('SELECT * FROM memories WHERE id=?').get(active.id).project_id, p1.id)
  assert.equal(b.db.prepare('SELECT * FROM memories WHERE id=?').get(global.id).project_id, null)
  replay(b, afterMove)
  replay(b, initial)
  replay(a, exportVerified(b))

  // Moving back P2 -> P1 syncs cleanly too.
  moveSession(a.db, 'codex:s1', p1.id)
  const movedBack = exportVerified(a)
  assert.equal(sync(b, movedBack).updated, 1)
  assert.equal(b.db.prepare('SELECT * FROM memories WHERE id=?').get(cand.id).project_id, p1.id)
  assert.equal(b.db.prepare('SELECT * FROM memories WHERE id=?').get(cand.id).rev_count, 3)
  replay(b, afterMove)
})

test('并发移动会话与审核/编辑或异地移动会形成分叉并在裁决后双向收敛', t => {
  for (const choice of ['keep_a', 'keep_b', 'dismiss']) {
    const a = makeDevice(t, 'A')
    const b = makeDevice(t, 'B')
    const p1 = saveProject(a.db, { name: 'One' })
    const p2 = saveProject(a.db, { name: 'Two' })
    a.seedSession('codex:s1', p1.id)
    const cand = a.v.create({
      project_id: p1.id, title: '候选规则', content: '使用 4177',
      category: 'workflow', status: 'candidate', source_session_id: 'codex:s1',
    })
    sync(b, exportVerified(a))

    moveSession(a.db, 'codex:s1', p2.id)
    b.v.action(cand.id, 'approve', { reason: '审核通过' })

    const resB = sync(b, exportVerified(a))
    assert.equal(resB.updated, 1)
    assert.equal(resB.conflicts, 1)
    assert.equal(b.db.prepare('SELECT * FROM memories WHERE id=?').get(cand.id).project_id, p1.id)
    assert.equal(b.db.prepare('SELECT * FROM memories WHERE id=?').get(cand.id).status, 'active')

    const [issue] = b.v.conflicts('open')
    const expectedProj = (choice === 'keep_a' ? issue.a.project_id : choice === 'keep_b' ? issue.b.project_id : p1.id)
    b.v.resolve(issue.id, { action: choice, reason: '裁决' })
    assert.equal(b.db.prepare('SELECT * FROM memories WHERE id=?').get(cand.id).project_id, expectedProj)

    const resolved = exportVerified(b)
    sync(a, resolved)
    assert.equal(a.db.prepare('SELECT * FROM memories WHERE id=?').get(cand.id).project_id, expectedProj)
    assert.equal(a.v.conflicts('open').length, 0)
    assert.equal(b.v.conflicts('open').length, 0)
    replay(a, resolved)
    replay(b, resolved)
  }

  // Concurrent move to different target projects.
  const a = makeDevice(t, 'A')
  const b = makeDevice(t, 'B')
  const p1 = saveProject(a.db, { name: 'P1' })
  const p2 = saveProject(a.db, { name: 'P2' })
  const p3 = saveProject(a.db, { name: 'P3' })
  a.seedSession('codex:s1', p1.id)
  const cand = a.v.create({
    project_id: p1.id, title: '迁移项', content: '两端移往不同项目',
    category: 'task', status: 'candidate', source_session_id: 'codex:s1',
  })
  sync(b, exportVerified(a))
  b.seedSession('codex:s1', p1.id)
  moveSession(a.db, 'codex:s1', p2.id)
  moveSession(b.db, 'codex:s1', p3.id)
  assert.equal(sync(b, exportVerified(a)).conflicts, 1)
  const [fork] = b.v.conflicts('open')
  const pickP2 = fork.a.project_id === p2.id ? 'keep_a' : 'keep_b'
  b.v.resolve(fork.id, { action: pickP2 })
  sync(a, exportVerified(b))
  assert.equal(a.db.prepare('SELECT * FROM memories WHERE id=?').get(cand.id).project_id, p2.id)
  assert.equal(b.db.prepare('SELECT * FROM memories WHERE id=?').get(cand.id).project_id, p2.id)
})

test('项目路径规则触发会话移动同样记录迁移版本并可同步', t => {
  const a = makeDevice(t, 'A')
  const b = makeDevice(t, 'B')
  const p1 = saveProject(a.db, { name: 'Initial' })
  const p2 = saveProject(a.db, { name: 'Target' })
  a.seedSession('codex:rule', p1.id, 'rule session', 'C:/__mh__/target-dir')
  const cand = a.v.create({
    project_id: p1.id, title: '规则候选', content: '测试路径规则',
    category: 'workflow', status: 'candidate', source_session_id: 'codex:rule',
  })
  sync(b, exportVerified(a))
  saveProject(a.db, { paths: ['C:/__mh__/target-dir'] }, p2.id)
  assert.equal(a.db.prepare('SELECT * FROM memories WHERE id=?').get(cand.id).project_id, p2.id)
  assert.equal(a.v.revisions(cand.id)[0].action, 'move')
  assert.equal(sync(b, exportVerified(a)).updated, 1)
  assert.equal(b.db.prepare('SELECT * FROM memories WHERE id=?').get(cand.id).project_id, p2.id)
})

test('合并项目保留全部记忆/替代链/冲突，处理离线新增与编辑并重定向旧包', t => {
  const a = makeDevice(t, 'A')
  const b = makeDevice(t, 'B')
  const c = makeDevice(t, 'C')
  const src = saveProject(a.db, { name: 'Legacy', paths: ['C:/__mh__/old'], aliases: ['old-alias'] })
  const dst = saveProject(a.db, { name: 'Main', paths: ['C:/__mh__/new'] })
  a.seedSession('codex:src', src.id, 'src session', 'C:/__mh__/old')
  const mOld = a.v.create({ project_id: src.id, title: '旧规则', content: '端口 4177', topic_key: 'srv.port' })
  const mNew = a.v.action(mOld.id, 'supersede', { content: '端口 5173', reason: '升级' })
  const mCand = a.v.create({ project_id: src.id, title: '候选', content: '待审核项', status: 'candidate', source_session_id: 'codex:src' })
  const mKeep = a.v.create({ project_id: src.id, title: '冲突项A', content: '启用缓存', topic_key: 'cache.mode' })
  const mOpp = a.v.create({ project_id: src.id, title: '冲突项B', content: '禁用缓存', topic_key: 'cache.mode' })
  const mForgotten = a.v.create({ project_id: src.id, title: '遗忘项', content: '旧笔记' })
  a.v.action(mForgotten.id, 'forget')
  assert.equal(a.v.conflicts('open').length, 1)

  const preMerge = exportVerified(a)
  sync(b, preMerge)
  sync(c, preMerge)
  b.seedSession('codex:b-only', src.id, 'b session', 'C:/__mh__/b-old')
  const bOnly = b.v.create({ project_id: src.id, title: 'B 离线新增', content: '不能丢失' })
  b.v.edit(mKeep.id, { content: 'B 离线修改启用缓存' })
  const cOnly = c.v.create({ project_id: src.id, title: 'C 旧项目新增', content: '应自动落入新项目' })
  const staleC = exportVerified(c)

  saveProject(a.db, { action: 'merge', target_id: dst.id }, src.id)
  assert.ok(!listProjects(a.db).some(p => p.id === src.id))
  const mergedBundle = exportVerified(a)
  assert.ok(mergedBundle.projects.some(p => p.id === src.id && p.status === `merged:${dst.id}`))
  assert.equal(a.db.prepare('SELECT count(*) n FROM memories WHERE project_id=?').get(src.id).n, 0)
  assert.equal(a.db.prepare('SELECT * FROM memories WHERE id=?').get(mOld.id).superseded_by_id, mNew.id)

  // Stale C bundle redirects into dst and imports cOnly without resurrecting src.
  const fromC = sync(a, staleC)
  assert.equal(fromC.added, 1)
  assert.ok(!listProjects(a.db).some(p => p.id === src.id))
  assert.equal(a.db.prepare('SELECT * FROM memories WHERE id=?').get(cOnly.id).project_id, dst.id)

  // B receives A's merge: bOnly moves into dst, offline edit on mKeep forks inside dst.
  const resB = sync(b, mergedBundle)
  assert.ok(resB.updated >= 1)
  assert.ok(resB.conflicts >= 1)
  assert.ok(!listProjects(b.db).some(p => p.id === src.id))
  assert.equal(b.db.prepare('SELECT * FROM memories WHERE id=?').get(bOnly.id).project_id, dst.id)
  assert.equal(b.db.prepare('SELECT * FROM memories WHERE id=?').get(mCand.id).project_id, dst.id)
  assert.equal(b.db.prepare('SELECT * FROM memories WHERE id=?').get(mOld.id).project_id, dst.id)
  assert.equal(b.db.prepare('SELECT * FROM memories WHERE id=?').get(mNew.id).project_id, dst.id)
  assert.equal(b.db.prepare('SELECT * FROM memories WHERE id=?').get(mForgotten.id).project_id, dst.id)
  assert.equal(b.db.prepare('SELECT * FROM sessions WHERE id=?').get('codex:b-only').project_id, dst.id)
  assert.equal(b.db.prepare('SELECT * FROM memories WHERE id=?').get(mKeep.id).content, 'B 离线修改启用缓存')
  assert.ok(b.v.conflicts('open').some(issue => issue.memory_a_id === mKeep.id && issue.memory_b_id === mKeep.id))
  assert.equal(b.db.prepare('SELECT count(*) n FROM memory_conflicts WHERE project_id=?').get(src.id).n, 0)

  // Bidirectional sync back to A carries bOnly and the fork cleanly.
  const fromB = sync(a, exportVerified(b))
  assert.equal(fromB.added, 1)
  assert.equal(a.db.prepare('SELECT * FROM memories WHERE id=?').get(bOnly.id).project_id, dst.id)
  assert.equal(a.db.prepare('SELECT * FROM memories WHERE id=?').get(mOpp.id).project_id, dst.id)
  replay(b, mergedBundle)
  replay(a, staleC)
  assert.equal(sync(b, staleC).added, 1)
  assert.equal(b.db.prepare('SELECT * FROM memories WHERE id=?').get(cOnly.id).project_id, dst.id)
  replay(b, staleC)

  // Reverting a moved memory stays in its current project rather than reverting to deleted src.
  const firstRev = a.v.revisions(mNew.id).at(-1)
  a.v.action(mNew.id, 'revert', { rev_id: firstRev.id })
  assert.equal(a.db.prepare('SELECT * FROM memories WHERE id=?').get(mNew.id).project_id, dst.id)
})

test('链式合并 S->T->U 与反向并发合并环 S->T / T->S 均确定性收敛', t => {
  // Chain: A merges S->T, B merges T->U.
  const a = makeDevice(t, 'A')
  const b = makeDevice(t, 'B')
  const s = saveProject(a.db, { name: 'S' })
  const pT = saveProject(a.db, { name: 'T' })
  const u = saveProject(a.db, { name: 'U' })
  const ms = a.v.create({ project_id: s.id, title: 'MS', content: 'from S' })
  const mt = a.v.create({ project_id: pT.id, title: 'MT', content: 'from T' })
  sync(b, exportVerified(a))
  saveProject(a.db, { action: 'merge', target_id: pT.id }, s.id)
  saveProject(b.db, { action: 'merge', target_id: u.id }, pT.id)
  sync(b, exportVerified(a))
  sync(a, exportVerified(b))
  for (const dev of [a, b]) {
    assert.deepEqual(listProjects(dev.db).map(p => p.id).sort(), ['inbox', u.id].sort())
    assert.equal(dev.db.prepare('SELECT * FROM memories WHERE id=?').get(ms.id).project_id, u.id)
    assert.equal(dev.db.prepare('SELECT * FROM memories WHERE id=?').get(mt.id).project_id, u.id)
  }

  // Test both merge directions against fixed IDs so winner < loser and loser < winner are both exercised.
  const idA = '11111111-1111-4111-8111-111111111111'
  const idB = '22222222-2222-4222-8222-222222222222'
  for (const [srcId, dstId] of [[idA, idB], [idB, idA]]) {
    const c1 = makeDevice(t, 'C1')
    const c2 = makeDevice(t, 'C2')
    const ts = '2026-12-24T00:00:00.000Z'
    for (const [id, name] of [[srcId, 'P1'], [dstId, 'P2']]) {
      c1.db.prepare('INSERT INTO projects(id,name,slug,created_at,updated_at) VALUES(?,?,?,?,?)').run(id, name, id, ts, ts)
    }
    const winner = idA
    const m1 = c1.v.create({ project_id: srcId, title: 'M1', content: 'one' })
    const m2 = c1.v.create({ project_id: dstId, title: 'M2', content: 'two' })
    sync(c2, exportVerified(c1))
    saveProject(c1.db, { action: 'merge', target_id: dstId }, srcId)
    saveProject(c2.db, { action: 'merge', target_id: srcId }, dstId)
    const b1 = exportVerified(c1)
    const b2 = exportVerified(c2)
    sync(c1, b2)
    sync(c2, b1)
    for (const dev of [c1, c2]) {
      assert.deepEqual(listProjects(dev.db).map(p => p.id).sort(), ['inbox', winner].sort())
      assert.equal(dev.db.prepare('SELECT * FROM memories WHERE id=?').get(m1.id).project_id, winner)
      assert.equal(dev.db.prepare('SELECT * FROM memories WHERE id=?').get(m2.id).project_id, winner)
    }
  }
})

test('分叉合并 S->T 与 S->U 不静默吞并 T/U，并保留记忆分叉待裁决', t => {
  const a = makeDevice(t, 'A')
  const b = makeDevice(t, 'B')
  const s = saveProject(a.db, { name: 'S' })
  const pT = saveProject(a.db, { name: 'T' })
  const u = saveProject(a.db, { name: 'U' })
  const m = a.v.create({ project_id: s.id, title: 'Shared', content: 'original' })
  sync(b, exportVerified(a))
  saveProject(a.db, { action: 'merge', target_id: pT.id }, s.id)
  saveProject(b.db, { action: 'merge', target_id: u.id }, s.id)
  const res = sync(b, exportVerified(a))
  assert.equal(res.conflicts, 1)
  const ids = listProjects(b.db).map(p => p.id)
  assert.ok(ids.includes(pT.id) && ids.includes(u.id) && !ids.includes(s.id))
  assert.equal(b.db.prepare('SELECT * FROM memories WHERE id=?').get(m.id).project_id, u.id)
})

test('git_remote 不同项目 ID 映射迁移后转发到第三台设备且不发生往返循环', t => {
  const a = makeDevice(t, 'A')
  const b = makeDevice(t, 'B')
  const c = makeDevice(t, 'C')
  const p1 = saveProject(a.db, { name: 'Src' })
  const remote = 'github.com/example/shared-move'
  a.db.prepare(`INSERT INTO projects(id,name,slug,root_paths_json,git_remote,devices_json,created_at,updated_at)
    VALUES('p-auto-remote','Auto','auto-remote','["C:/a/repo"]',?,'["A"]','2026-12-24T00:00:00.000Z','2026-12-24T00:00:00.000Z')`).run(remote)
  const p2b = saveProject(b.db, { name: 'Manual' })
  b.db.prepare('UPDATE projects SET git_remote=? WHERE id=?').run(remote, p2b.id)
  a.seedSession('codex:mv', p1.id)
  const m = a.v.create({ project_id: p1.id, title: '迁入远端项目', content: '测试映射', status: 'candidate', source_session_id: 'codex:mv' })
  sync(b, exportVerified(a))
  moveSession(a.db, 'codex:mv', 'p-auto-remote')
  assert.equal(sync(b, exportVerified(a)).updated, 1)
  assert.equal(b.db.prepare('SELECT * FROM memories WHERE id=?').get(m.id).project_id, p2b.id)
  const fromB = exportVerified(b)
  assert.equal(sync(c, fromB).added, 1)
  assert.equal(c.db.prepare('SELECT * FROM memories WHERE id=?').get(m.id).project_id, p2b.id)
  assert.equal(sync(a, fromB).updated, 1)
  assert.equal(a.db.prepare('SELECT * FROM memories WHERE id=?').get(m.id).project_id, p2b.id)
  // Second round must settle with zero new revisions.
  assert.equal(sync(b, exportVerified(a)).updated, 0)
  assert.equal(sync(a, exportVerified(b)).updated, 0)
  replay(b, exportVerified(a))
  replay(a, exportVerified(b))
})

test('防串项目与隔离校验拒绝所有伪造跨项目包且不留下部分写入', t => {
  const a = makeDevice(t, 'A')
  const b = makeDevice(t, 'B')
  const p1 = saveProject(a.db, { name: 'P1' })
  const p2 = saveProject(a.db, { name: 'P2' })
  a.seedSession('codex:s1', p1.id)
  const m1 = a.v.create({ project_id: p1.id, title: 'M1', content: '端口 4177', status: 'candidate', source_session_id: 'codex:s1' })
  const m2 = a.v.create({ project_id: p2.id, title: 'M2', content: '端口 5173', status: 'active' })
  const g = a.v.create({ project_id: null, title: 'Global', content: '全局', status: 'active' })
  sync(b, exportVerified(a))
  const before = snapshotTables(b.db)

  const tamper = fn => {
    const bundle = exportVerified(a)
    fn(bundle)
    assert.throws(() => b.v.importBundle(bundle, { preview: false }))
    assert.deepEqual(snapshotTables(b.db), before)
  }

  // 1. Mutated project_id without a move revision.
  tamper(bundle => {
    bundle.memories.find(m => m.id === m1.id).project_id = p2.id
  })
  // 2. Fake move suffix on an edit revision.
  tamper(bundle => {
    const row = bundle.memories.find(m => m.id === m1.id)
    const rev = {
      id: 'fake-edit-rev', memory_id: m1.id, rev_no: 2, parent_rev_id: row.current_rev_id,
      action: 'edit', title: row.title, content: row.content, status: row.status,
      reason: formatMoveReason('fake', p1.id, p2.id), author_agent: 'evil', device_name: 'X',
      created_at: '2026-12-24T01:00:00.000Z', metadata: null, merge_parent_id: null, reverted_from: null,
    }
    bundle.memory_revisions.push(rev)
    row.project_id = p2.id
    row.current_rev_id = rev.id
    row.rev_count = 2
  })
  // 3. Mismatched move.to vs memory.project_id.
  tamper(bundle => {
    const row = bundle.memories.find(m => m.id === m1.id)
    const rev = {
      id: 'fake-move-rev', memory_id: m1.id, rev_no: 2, parent_rev_id: row.current_rev_id,
      action: 'move', title: row.title, content: row.content, status: row.status,
      reason: formatMoveReason('move', p1.id, 'other-id'), author_agent: 'evil', device_name: 'X',
      created_at: '2026-12-24T01:00:00.000Z', metadata: null, merge_parent_id: null, reverted_from: null,
    }
    bundle.memory_revisions.push(rev)
    row.project_id = p2.id
    row.current_rev_id = rev.id
    row.rev_count = 2
  })
  // 4. Global memory with action='move'.
  tamper(bundle => {
    const row = bundle.memories.find(m => m.id === g.id)
    const rev = {
      id: 'global-move', memory_id: g.id, rev_no: 2, parent_rev_id: row.current_rev_id,
      action: 'move', title: row.title, content: row.content, status: row.status,
      reason: formatMoveReason('move', p1.id, p2.id), author_agent: 'evil', device_name: 'X',
      created_at: '2026-12-24T01:00:00.000Z', metadata: null, merge_parent_id: null, reverted_from: null,
    }
    bundle.memory_revisions.push(rev)
    row.current_rev_id = rev.id
    row.rev_count = 2
  })
  // 5. Disjoint memory ID reused across projects.
  tamper(bundle => {
    bundle.memories = bundle.memories.filter(m => m.id === m1.id)
    const row = bundle.memories[0]
    const rev = {
      id: 'disjoint-rev', memory_id: m1.id, rev_no: 1, parent_rev_id: null,
      action: 'create', title: row.title, content: row.content, status: row.status,
      reason: 'create', author_agent: 'evil', device_name: 'X',
      created_at: '2026-12-24T01:00:00.000Z', metadata: null, merge_parent_id: null, reverted_from: null,
    }
    bundle.memory_revisions = [rev]
    row.project_id = p2.id
    row.current_rev_id = rev.id
    row.rev_count = 1
  })
  // 6. Cross-project superseded_by_id.
  tamper(bundle => {
    const row = bundle.memories.find(m => m.id === m1.id)
    row.status = 'superseded'
    row.superseded_by_id = m2.id
    const rev = bundle.memory_revisions.find(r => r.id === row.current_rev_id)
    rev.status = 'superseded'
    rev.metadata = { ...rev.metadata, superseded_by_id: m2.id }
  })
  // 7. Memory pointing to a merged tombstone project.
  tamper(bundle => {
    bundle.projects.find(p => p.id === p1.id).status = `merged:${p2.id}`
  })
  // 8. Cycle inside bundle tombstones.
  tamper(bundle => {
    bundle.memories = []
    bundle.memory_revisions = []
    bundle.projects.find(p => p.id === p1.id).status = `merged:${p2.id}`
    bundle.projects.find(p => p.id === p2.id).status = `merged:${p1.id}`
  })
  // 9. Colliding project ID with different git_remote.
  const x = makeDevice(t, 'X')
  const y = makeDevice(t, 'Y')
  x.db.prepare(`INSERT INTO projects(id,name,slug,git_remote,created_at,updated_at) VALUES('p-collide','A','a','github.com/org/one','2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z')`).run()
  y.db.prepare(`INSERT INTO projects(id,name,slug,git_remote,created_at,updated_at) VALUES('p-collide','B','b','github.com/org/two','2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z')`).run()
  assert.throws(() => y.v.importBundle(exportVerified(x), { preview: false }))
})

test('项目改名与描述同步收敛，未改动导入与会话扫描不误覆盖，并发各改字段均保留', t => {
  const a = makeDevice(t, 'A')
  const b = makeDevice(t, 'B')
  const c = makeDevice(t, 'C')
  const p = saveProject(a.db, { name: 'Demo', description: 'initial' })
  sync(b, exportVerified(a))

  // A edits name & description; B runs import-style updated_at bump without editing.
  saveProject(a.db, { name: 'Demo App', description: 'Main app' }, p.id)
  b.db.prepare('UPDATE projects SET updated_at=? WHERE id=?').run('2099-01-01T00:00:00.000Z', p.id)
  assignProject(b.db, 'C:/__mh_dummy__/extra-checkout', 'B')

  // Neither A<-B nor C<-B<-A lets untouched B overwrite A's edit.
  sync(a, exportVerified(b))
  assert.equal(a.db.prepare('SELECT name FROM projects WHERE id=?').get(p.id).name, 'Demo App')
  assert.equal(a.db.prepare('SELECT description FROM projects WHERE id=?').get(p.id).description, 'Main app')
  sync(b, exportVerified(a))
  assert.equal(b.db.prepare('SELECT name FROM projects WHERE id=?').get(p.id).name, 'Demo App')
  assert.equal(b.db.prepare('SELECT description FROM projects WHERE id=?').get(p.id).description, 'Main app')
  replay(b, exportVerified(a))

  // Concurrent name edit on A + description edit on B converge to both changes.
  saveProject(a.db, { name: 'Renamed A' }, p.id)
  saveProject(b.db, { description: 'Desc B' }, p.id)
  const ba = exportVerified(a)
  const bb = exportVerified(b)
  sync(a, bb)
  sync(b, ba)
  for (const dev of [a, b]) {
    const row = dev.db.prepare('SELECT name,description FROM projects WHERE id=?').get(p.id)
    assert.equal(row.name, 'Renamed A')
    assert.equal(row.description, 'Desc B')
  }

  // Fresh C importing untouched stale B-copy before A still adopts A's edit.
  const stale = makeDevice(t, 'S')
  const p2 = saveProject(stale.db, { name: 'Base', description: '' })
  const cleanB = makeDevice(t, 'B2')
  sync(cleanB, exportVerified(stale))
  saveProject(stale.db, { name: 'Updated Base', description: 'New Desc' }, p2.id)
  cleanB.db.prepare('UPDATE projects SET updated_at=? WHERE id=?').run('2099-01-01T00:00:00.000Z', p2.id)
  sync(c, exportVerified(cleanB))
  sync(c, exportVerified(stale))
  assert.equal(c.db.prepare('SELECT name FROM projects WHERE id=?').get(p2.id).name, 'Updated Base')
  assert.equal(c.db.prepare('SELECT description FROM projects WHERE id=?').get(p2.id).description, 'New Desc')

  // Deliberate revert back to prior name propagates.
  saveProject(stale.db, { name: 'Base' }, p2.id)
  sync(c, exportVerified(stale))
  assert.equal(c.db.prepare('SELECT name FROM projects WHERE id=?').get(p2.id).name, 'Base')

  // Inbox name/description are never overwritten.
  const forged = exportVerified(a)
  forged.projects.find(x => x.id === 'inbox').name = 'Hijacked'
  forged.projects.find(x => x.id === 'inbox').description = 'bad'
  sync(b, forged)
  assert.equal(b.db.prepare("SELECT name FROM projects WHERE id='inbox'").get().name, '未归类')
  assert.equal(b.db.prepare("SELECT description FROM projects WHERE id='inbox'").get().description, '')

  // Stale rename on merged source must not overwrite merge target's name/description.
  const mSrc = saveProject(a.db, { name: 'OldSrc', description: 'old' })
  const mDst = saveProject(a.db, { name: 'KeepDst', description: 'keep' })
  const oldSrc = makeDevice(t, 'OldSrcDev')
  sync(oldSrc, exportVerified(a))
  saveProject(a.db, { action: 'merge', target_id: mDst.id }, mSrc.id)
  saveProject(oldSrc.db, { name: 'LaterSrcName', description: 'later src' }, mSrc.id)
  sync(a, exportVerified(oldSrc))
  assert.equal(a.db.prepare('SELECT name FROM projects WHERE id=?').get(mDst.id).name, 'KeepDst')
  assert.equal(a.db.prepare('SELECT description FROM projects WHERE id=?').get(mDst.id).description, 'keep')
})

test('未初始化 versioning 的库直接移动/合并项目不报错，旧无版本记忆可迁移', t => {
  const db = openDb(':memory:')
  t.after(() => db.close())
  const p1 = saveProject(db, { name: 'First' })
  const p2 = saveProject(db, { name: 'Second' })
  db.prepare(`INSERT INTO sessions(id,source,external_id,project_id,title,message_count,content_hash)
    VALUES('codex:raw','codex','raw',?,'raw',0,'h')`).run(p1.id)
  db.prepare(`INSERT INTO memories(id,project_id,topic_key,title,content,category,scope,status,source_session_id,current_rev_id,rev_count,created_at,updated_at)
    VALUES('m-legacy',?,'t','legacy','content','workflow','project','candidate','codex:raw',NULL,0,'2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z')`).run(p1.id)
  moveSession(db, 'codex:raw', p2.id)
  assert.equal(db.prepare("SELECT project_id FROM memories WHERE id='m-legacy'").get().project_id, p2.id)
  saveProject(db, { action: 'merge', target_id: p1.id }, p2.id)
  assert.equal(db.prepare("SELECT project_id FROM memories WHERE id='m-legacy'").get().project_id, p1.id)
})

test('WebDAV 条件更新契约兼容迁移、改名与合并，未拉取时拒绝覆盖', async t => {
  let stored
  let etag
  let generation = 0
  const server = createServer((req, res) => {
    if (req.method === 'GET') {
      if (stored === undefined) { res.writeHead(404).end(); return }
      res.writeHead(200, { etag, 'content-type': 'application/json' }).end(stored)
      return
    }
    if (req.method === 'PUT') {
      const chunks = []
      req.on('data', chunk => chunks.push(chunk))
      req.on('end', () => {
        const exists = stored !== undefined
        if ((req.headers['if-none-match'] === '*' && exists) ||
            (req.headers['if-match'] && req.headers['if-match'] !== etag)) {
          res.writeHead(412).end()
          return
        }
        stored = Buffer.concat(chunks).toString('utf8')
        etag = `"v${++generation}"`
        res.writeHead(exists ? 204 : 201, { etag }).end()
      })
      return
    }
    res.writeHead(405).end()
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => { server.close(); server.closeAllConnections() })
  const davUrl = `http://127.0.0.1:${server.address().port}/dav`

  const a = makeDevice(t, 'A')
  const b = makeDevice(t, 'B')
  a.v.webdav.configure({ url: davUrl })
  b.v.webdav.configure({ url: davUrl })

  const p1 = saveProject(a.db, { name: 'Initial' })
  const p2 = saveProject(a.db, { name: 'Dest' })
  a.seedSession('codex:dav', p1.id)
  const m = a.v.create({ project_id: p1.id, title: '共享候选', content: 'v1', status: 'candidate', source_session_id: 'codex:dav' })
  assert.equal((await a.v.webdav.push()).status, 201)

  const firstPull = await b.v.webdav.pull()
  b.v.importBundle(firstPull.bundle, { preview: false })

  // Unpulled local move must NOT overwrite remote.
  moveSession(a.db, 'codex:dav', p2.id)
  saveProject(a.db, { name: 'Renamed Dest', description: 'updated' }, p2.id)
  await assert.rejects(a.v.webdav.push(), err => err.code === 'WEBDAV_CONFLICT' && err.http_status === 412)

  // Once B has matching remote state (after pull+import+pull), conditional PUT succeeds with If-Match.
  stored = JSON.stringify(exportVerified(a))
  etag = '"v-moved"'
  const secondPull = await b.v.webdav.pull()
  b.v.importBundle(secondPull.bundle, { preview: false })
  assert.equal(b.db.prepare('SELECT project_id FROM memories WHERE id=?').get(m.id).project_id, p2.id)
  assert.equal(b.db.prepare('SELECT name FROM projects WHERE id=?').get(p2.id).name, 'Renamed Dest')
  const thirdPull = await b.v.webdav.pull()
  assert.deepEqual(thirdPull.preview, { added: 0, updated: 0, skipped: 1, conflicts: 0 })
  b.v.edit(m.id, { content: 'v2' })
  assert.deepEqual(await b.v.webdav.push(), { ok: true, status: 204 })
})
