import assert from 'node:assert/strict'
import test from 'node:test'
import { openDb } from '../server/db.js'
import { createVersioning } from '../server/versioning.mjs'

function device(t) {
  const db = openDb(':memory:')
  t.after(() => db.close())
  const v = createVersioning(db)
  return { db, v }
}

function create(v) {
  return v.create({
    project_id: 'inbox', scope: 'project', category: 'project', status: 'active',
    topic_key: 'image.output_resolution', title: '输出分辨率',
    content: '输出宽度为 1200px', reason: '初始设置',
  })
}

function edit(v, row, width) {
  return v.edit(row.id, {
    expected_rev_id: row.current_rev_id, content: `输出宽度为 ${width}px`, reason: `调整至 ${width}px`,
  })
}

function current(db, id) {
  return db.prepare('SELECT * FROM memories WHERE id=?').get(id)
}

function state(db) {
  return ['projects', 'memories', 'memory_revisions', 'memory_conflicts'].map(table =>
    db.prepare(`SELECT * FROM ${table} ORDER BY id`).all())
}

// Serialize for each call so the importer cannot use object identity or mutate the next replay.
function merge({ db, v }, json) {
  const before = state(db)
  const snapshots = db.prepare('SELECT * FROM sync_snapshots ORDER BY id')
  const log = snapshots.all()
  const preview = v.importBundle(JSON.parse(json), { preview: true })
  assert.deepEqual(state(db), before, 'preview changed project or memory data')
  assert.deepEqual(snapshots.all(), log, 'preview persisted a sync snapshot')
  const result = v.importBundle(JSON.parse(json), { preview: false })
  for (const key of ['added', 'updated', 'conflicts', 'skipped']) {
    assert.ok(Number.isSafeInteger(result[key]) && result[key] >= 0, key)
    assert.equal(result[key], preview[key], `preview mismatch: ${key}`)
  }
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), [])
  return result
}

function replay(target, json) {
  // A confirmed import may append an audit snapshot, but must leave the domain rows intact.
  const before = state(target.db)
  const result = merge(target, json)
  assert.equal(result.added, 0)
  assert.equal(result.updated, 0)
  assert.equal(result.conflicts, 0)
  assert.ok(result.skipped >= 1)
  assert.deepEqual(state(target.db), before)
}

function sharedBase(t) {
  const local = device(t)
  const remote = device(t)
  const base = create(local.v)
  const initial = JSON.stringify(local.v.exportBundle())
  const result = merge(remote, initial)
  assert.equal(result.added, 1)
  assert.equal(result.conflicts, 0)
  assert.equal(current(remote.db, base.id).current_rev_id, base.current_rev_id)
  return { local, remote, base, initial }
}

test('fast-forward preserves intermediate parents and ignores identical and stale bundles', t => {
  const { local, remote, base, initial } = sharedBase(t)
  const middle = edit(local.v, base, 1440)
  const latest = edit(local.v, middle, 1600)
  const json = JSON.stringify(local.v.exportBundle())
  const result = merge(remote, json)
  assert.equal(result.updated, 1)
  assert.equal(result.added, 0)
  assert.equal(result.conflicts, 0)
  assert.equal(current(remote.db, base.id).current_rev_id, latest.current_rev_id)
  assert.deepEqual(remote.v.revisions(base.id).map(r => [r.id, r.parent_rev_id, r.content]), [
    [latest.current_rev_id, middle.current_rev_id, latest.content],
    [middle.current_rev_id, base.current_rev_id, middle.content],
    [base.current_rev_id, null, base.content],
  ])
  replay(remote, json)
  replay(remote, initial)
})

for (const longer of [false, true]) {
  test(`divergent ${longer ? 'longer' : 'equal-length'} history preserves local decision and records one conflict`, t => {
    const { local, remote, base } = sharedBase(t)
    const mine = edit(local.v, base, 1600)
    const theirs = edit(remote.v, base, 1920)
    const incoming = longer ? edit(remote.v, theirs, 2048) : theirs
    const history = local.v.revisions(base.id)
    const json = JSON.stringify(remote.v.exportBundle())
    const result = merge(local, json)
    assert.equal(result.conflicts, 1)
    const kept = current(local.db, base.id)
    assert.equal(kept.content, mine.content)
    assert.equal(kept.status, 'active')
    for (const revision of history) {
      assert.deepEqual(local.v.revisions(base.id).find(r => r.id === revision.id), revision)
    }
    const contents = local.db.prepare('SELECT content FROM memory_revisions').all().map(r => r.content)
    assert.ok(contents.includes(theirs.content), 'lost first divergent revision')
    assert.ok(contents.includes(incoming.content), 'lost remote tip')
    const conflicts = local.v.conflicts('open')
    assert.equal(conflicts.length, 1)
    const [{ id, a, b }] = conflicts
    assert.deepEqual([a.content, b.content].sort(), [mine.content, incoming.content].sort())
    replay(local, json)
    local.v.resolve(id, { action: a.content === mine.content ? 'keep_a' : 'keep_b', reason: '保留本地设置' })
    assert.equal(local.v.conflicts('open').length, 0)
    assert.equal(current(local.db, base.id).content, mine.content)
    replay(local, json)
  })
}

test('preview detects a semantic conflict between independent IDs and replay respects dismissal', t => {
  const local = device(t)
  const remote = device(t)
  const mine = create(local.v)
  const theirs = edit(remote.v, create(remote.v), 1600)
  assert.notEqual(mine.id, theirs.id)
  const json = JSON.stringify(remote.v.exportBundle())
  const result = merge(local, json)
  assert.equal(result.added, 1)
  assert.equal(result.conflicts, 1)
  const open = local.v.conflicts('open')
  assert.equal(open.length, 1)
  assert.deepEqual([open[0].a.id, open[0].b.id].sort(), [mine.id, theirs.id].sort())
  local.v.resolve(open[0].id, { action: 'dismiss', reason: '不同输出场景' })
  assert.equal(local.v.conflicts('open').length, 0)
  replay(local, json)
})
