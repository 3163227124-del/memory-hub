import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { closeSync, copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync,
  readFileSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync, writeSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createApp } from '../server/app.js'
import { fingerprint } from '../server/backup-files.mjs'
import { openDb } from '../server/db.js'
import { createBackups } from '../server/backup.mjs'

const digest = file => createHash('sha256').update(readFileSync(file)).digest('hex')
const artifact = (directory, id) => join(directory, 'snapshots', id, 'memory-hub.db')

async function fixture(t, { memory = false, windows, clock } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'memory-hub-backup-'))
  const filename = memory ? ':memory:' : join(root, '测试资料 memory hub.db')
  const app = createApp({ filename, backupOptions: { clock, windows } })
  const server = app.listen(0, '127.0.0.1')
  t.after(async () => {
    await new Promise(resolve => server.close(resolve))
    app.locals.db.close()
    rmSync(root, { recursive: true, force: true })
  })
  await once(server, 'listening')
  const base = 'http://127.0.0.1:' + server.address().port + '/api'
  async function api(path, body, status = 200, headers = {}) {
    const options = body === undefined ? { headers } : {
      method: 'POST', body: JSON.stringify(body), headers: { 'Content-Type': 'application/json', ...headers }
    }
    const response = await fetch(base + path, options)
    const data = await response.json()
    assert.equal(response.status, status, `${path} ${JSON.stringify(data)}`)
    return data
  }
  return { root, filename, db: app.locals.db, api, directory: app.locals.backups.directory }
}

function readSqlite(path, read) {
  const db = new DatabaseSync(path, { readOnly: true })
  try { return read(db) }
  finally { db.close() }
}

test('内存 GET 返回完整默认状态，guard 与输入检查阻止文件操作', async t => {
  const { api, root } = await fixture(t, { memory: true })
  assert.deepEqual(await api('/backups'), { enabled: false, intervalHours: 6, keep: 14, directory: '', nextAt: null,
    running: false, history: [], lastSuccess: null })
  assert.match((await api('/backups/run', {}, 409)).error, /内存数据库/)
  assert.match((await api('/backups/plan', { enabled: true, intervalHours: 6, keep: 14 }, 409)).error, /内存数据库/)
  assert.match((await api('/backups/open', {}, 409)).error, /内存数据库/)
  assert.equal((await api('/backups/task')).status, 'unsupported')
  assert.equal((await api('/backups/task', { action: 'install', confirm: true }, 409)).status, 'unsupported')
  await api('/backups', undefined, 403, { Origin: 'http://127.0.0.1:1' })
  await api('/backups/run', {}, 403, { 'Sec-Fetch-Site': 'cross-site' })
  await api('/backups/run', {}, 415, { 'Content-Type': 'text/plain' })
  await api('/backups/open', { path: root }, 400)
  await api('/backups/run?directory=somewhere', {}, 400)
})

test('在线快照包含尚未 checkpoint 的 WAL 记录，独立恢复可重复且不修改源库，同步包无保密字段', async t => {
  const { api, db, filename, root, directory } = await fixture(t)
  assert.equal(existsSync(directory), false)
  assert.equal((await api('/backups')).nextAt, null)
  assert.equal(existsSync(directory), false)
  db.exec('PRAGMA wal_autocheckpoint=0; PRAGMA wal_checkpoint(TRUNCATE)')
  const original = await api('/memories', { title: '临时 WAL 条目', content: '只出现在 WAL 的内容' })
  const key = 'isolated_gateway_fixture_key'
  const password = 'isolated_webdav_fixture_secret'
  await api('/settings', { gateway: 'http://127.0.0.1:9', key, webdav_url: 'http://127.0.0.1:9/', password })
  assert.ok(statSync(filename + '-wal').size > 32)
  const mainOnly = join(root, 'main-only.db')
  copyFileSync(filename, mainOnly)
  const content = database => database.prepare('SELECT content FROM memories WHERE id=?').get(original.id)?.content
  assert.equal(readSqlite(mainOnly, content), undefined)

  const backup = await api('/backups/run', {})
  const path = artifact(directory, backup.id)
  assert.equal(backup.kind, 'manual')
  assert.equal(backup.status, 'ok')
  assert.equal(backup.bytes, statSync(path).size)
  assert.match(backup.sha256, /^[a-f0-9]{64}$/)
  assert.equal(backup.sha256, digest(path))
  assert.equal(readSqlite(path, content), '只出现在 WAL 的内容')
  assert.equal(readSqlite(path, database => database.prepare('PRAGMA integrity_check').get().integrity_check), 'ok')
  for (const suffix of ['-wal', '-shm', '-journal']) assert.equal(existsSync(path + suffix), false)
  const settings = readSqlite(path, database => database.prepare('SELECT value_json FROM sync_settings').get().value_json)
  assert.ok(!settings.includes(key) && !settings.includes(password))
  const bundle = await api('/bundle')
  assert.deepEqual(Object.keys(bundle).sort(), ['device_name', 'format', 'memories', 'memory_conflicts', 'memory_revisions', 'projects', 'snapshot_at', 'version'])
  const serialized = JSON.stringify(bundle)
  for (const value of [key, password, backup.id, backup.sha256, 'catalog.sqlite', 'memory_hub_backup_origin']) {
    assert.equal(serialized.includes(value), false)
  }

  await api(`/backups/${backup.id}/restore`, { confirm: false }, 400)
  await api(`/backups/${backup.id}/restore`, { confirm: true, path: filename }, 400)
  await api('/backups/%2e%2e%2fsource/verify', {}, 400)
  await api(`/backups/${randomUUID()}/verify`, {}, 404)
  await api(`/memories/${original.id}`, { action: 'edit', content: '备份后对原库的修改' })
  const liveDigest = digest(filename + '-wal')
  assert.equal((await api(`/backups/${backup.id}/verify`, {})).sha256, backup.sha256)
  const first = await api(`/backups/${backup.id}/restore`, { confirm: true })
  const second = await api(`/backups/${backup.id}/restore`, { confirm: true })
  assert.notEqual(first.path, second.path)
  for (const { path: folder } of [first, second]) {
    assert.equal(join(directory, 'restores'), join(folder, '..'))
    const restored = join(folder, 'memory-hub.db')
    assert.equal(digest(restored), backup.sha256)
    assert.equal(readSqlite(restored, content), '只出现在 WAL 的内容')
  }
  assert.equal(content(db), '备份后对原库的修改')
  assert.equal(digest(filename + '-wal'), liveDigest)
  const state = await api('/backups')
  assert.equal(state.lastSuccess, backup.at)
  assert.deepEqual(state.history, [backup])
})

test('失败留下明确历史并保住成功副本，重试成功后只轮转已登记的副本', async t => {
  const { api, directory } = await fixture(t)
  await api('/backups/plan', { enabled: false, intervalHours: 1, keep: 1 })
  const previous = await api('/backups/run', {})
  const snapshots = join(directory, 'snapshots')
  const held = join(directory, 'held-for-test')
  renameSync(snapshots, held)
  writeFileSync(snapshots, 'temporary obstruction')
  const failure = await api('/backups/run', {}, 409)
  assert.match(failure.error, /目录/)
  unlinkSync(snapshots)
  renameSync(held, snapshots)
  const state = await api('/backups')
  assert.deepEqual(state.history.map(row => row.status), ['failed', 'ok'])
  assert.equal(state.history[0].error, failure.error)
  assert.equal(state.lastSuccess, previous.at)
  assert.equal(digest(artifact(directory, previous.id)), previous.sha256)
  await api(`/backups/${state.history[0].id}/restore`, { confirm: true }, 409)

  const unrelated = artifact(directory, randomUUID())
  mkdirSync(join(unrelated, '..'))
  writeFileSync(unrelated, 'unrelated file')
  const fresh = await api('/backups/run', {})
  assert.equal(readFileSync(unrelated, 'utf8'), 'unrelated file')
  assert.equal(existsSync(artifact(directory, previous.id)), false)
  assert.equal(digest(artifact(directory, fresh.id)), fresh.sha256)
  const rotated = await api('/backups')
  assert.deepEqual(rotated.history.map(row => row.status), ['ok', 'failed'])
  assert.equal(rotated.lastSuccess, fresh.at)
})

function rewriteFirstPageByte(path, position) {
  const fd = openSync(path, 'r+')
  try { writeSync(fd, Buffer.from([0xff]), 0, 1, position) }
  finally { closeSync(fd) }
}

function registerCurrentDigest(directory, id) {
  const path = artifact(directory, id)
  const info = lstatSync(path, { bigint: true })
  const catalog = new DatabaseSync(join(directory, 'catalog.sqlite'))
  try {
    catalog.prepare('UPDATE backup_history SET bytes=?,sha256=?,fingerprint=? WHERE id=?')
      .run(Number(info.size), digest(path), fingerprint(info), id)
  } finally { catalog.close() }
}

test('大小不变的损坏、页完整性和来源归属分别阻止恢复', async t => {
  let time = Date.now()
  const { api, directory } = await fixture(t, { clock: () => time++ })
  const previous = await api('/backups/run', {})
  const badDigest = await api('/backups/run', {})
  rewriteFirstPageByte(artifact(directory, badDigest.id), 0)
  assert.equal(statSync(artifact(directory, badDigest.id)).size, badDigest.bytes)
  const changed = await api('/backups')
  assert.equal(changed.history[0].status, 'invalid')
  assert.equal(changed.lastSuccess, previous.at)
  assert.match((await api(`/backups/${badDigest.id}/verify`, {}, 409)).error, /摘要/)
  await api(`/backups/${badDigest.id}/restore`, { confirm: true }, 409)

  const badIntegrity = await api('/backups/run', {})
  const path = artifact(directory, badIntegrity.id)
  const pageOffset = readSqlite(path, db => (db.prepare("SELECT rootpage FROM sqlite_schema WHERE name='messages'").get().rootpage - 1) *
    db.prepare('PRAGMA page_size').get().page_size)
  rewriteFirstPageByte(path, pageOffset)
  registerCurrentDigest(directory, badIntegrity.id)
  assert.match((await api(`/backups/${badIntegrity.id}/restore`, { confirm: true }, 409)).error, /完整性|损坏/)

  const foreign = await api('/backups/run', {})
  const db = new DatabaseSync(artifact(directory, foreign.id))
  try { db.prepare('UPDATE memory_hub_backup_origin SET source_id=?').run(randomUUID()) }
  finally { db.close() }
  registerCurrentDigest(directory, foreign.id)
  assert.match((await api(`/backups/${foreign.id}/verify`, {}, 409)).error, /不属于/)
  const withJournal = await api('/backups/run', {})
  const journal = artifact(directory, withJournal.id) + '-journal'
  writeFileSync(journal, 'unregistered snapshot journal')
  assert.match((await api(`/backups/${withJournal.id}/verify`, {}, 409)).error, /副本旁出现 SQLite 日志/)
  const state = await api('/backups')
  assert.deepEqual(state.history.map(row => row.status), ['invalid', 'invalid', 'invalid', 'invalid', 'ok'])
  assert.equal(state.lastSuccess, previous.at)
  assert.equal(existsSync(journal), true)
  assert.equal(existsSync(join(directory, 'restores')), false)
})

test('目录索引不能用于另一库，轮转和验证跳过被换成链接的已登记目录', async t => {
  const { api, directory, root } = await fixture(t)
  const original = await api('/backups/run', {})
  const otherFilename = join(root, 'another.db')
  const otherDb = openDb(otherFilename)
  try {
    const other = createBackups(otherDb)
    cpSync(directory, other.directory, { recursive: true })
    await assert.rejects(other.run(), /其他数据库/)
    assert.equal(digest(artifact(other.directory, original.id)), original.sha256)
  } finally { otherDb.close() }

  const folder = join(artifact(directory, original.id), '..')
  const displaced = join(root, 'moved')
  renameSync(folder, displaced)
  symlinkSync(displaced, folder, process.platform === 'win32' ? 'junction' : 'dir')
  await api('/backups/plan', { enabled: false, intervalHours: 1, keep: 1 })
  await api(`/backups/${original.id}/verify`, {}, 409)
  await api('/backups/run', {})
  assert.equal(digest(join(displaced, 'memory-hub.db')), original.sha256)
  assert.equal((await api('/backups')).history[1].status, 'invalid')
})