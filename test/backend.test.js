import test from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { request } from 'node:http'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createApp } from '../server/app.js'
import { openDb } from '../server/db.js'
import { assignProject, saveProject } from '../server/projects.js'
import { redact } from '../server/redact.js'

const rollout = 'rollout-2025-01-02T03-04-05-01234567-89ab-4cde-8123-0123456789ab.jsonl'

function writeSession(root, id, cwd, messages, filename = 'rollout-' + id + '.jsonl') {
  const records = [
    { type: 'session_meta', payload: { id, cwd } },
    ...messages.map(message => ({ type: 'event_msg', payload: { type: 'user_message', message } }))
  ]
  writeFileSync(join(root, filename), records.map(row => JSON.stringify(row)).join('\n'))
}

function directory(t) {
  const root = mkdtempSync(join(import.meta.dirname, '.test-backend-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return root
}

async function fixture(t) {
  const root = directory(t)
  const paths = { codex: root, 'alma-md': root, 'gemini-cli': join(root, 'summary.db') }
  const app = createApp({ filename: ':memory:', paths })
  const db = app.locals.db
  const server = app.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(async () => {
    await new Promise(resolve => server.close(resolve))
    db.close()
  })
  const port = server.address().port
  const origin = 'http://127.0.0.1:' + port

  // node:http lets the guard tests set Host independently of the loopback destination.
  async function api(path, body, status = 200, headers = {}) {
    const method = body === undefined ? 'GET' : 'POST'
    const req = request({
      host: '127.0.0.1', port, path: '/api' + path, method,
      headers: { Origin: origin, 'Content-Type': 'application/json', ...headers }
    })
    const response = once(req, 'response')
    req.end(JSON.stringify(body))
    const [res] = await response
    let data = ''
    res.setEncoding('utf8')
    for await (const chunk of res) data += chunk
    assert.equal(res.statusCode, status, method + ' ' + path)
    return JSON.parse(data)
  }
  return { api, db, paths, root, port }
}

test('两次同步保留消息 ID、来源文件名和脱敏计数，索引无重复', async t => {
  const { api, root } = await fixture(t)
  const sensitive = 'sk-' + 'x'.repeat(24)
  writeSession(root, 'sync', 'sandbox', ['约定使用中文检索', sensitive], rollout)
  const sync = () => api('/sync', { source: 'codex' })
  const first = await sync()
  assert.equal(first.runs[0].added, 1)
  const session = await api('/sessions/codex%3Async')
  assert.equal(session.raw_path, join(root, rollout))
  assert.equal(session.messages[1].content, '[REDACTED]')
  const second = await sync()
  assert.equal(second.runs[0].added, 0)
  assert.equal(second.runs[0].updated, 0)
  assert.deepEqual(second.stats, first.stats)
  assert.equal(second.stats.sessions, 1)
  assert.equal(second.stats.messages, 2)
  assert.equal(second.stats.redactions, 1)
  assert.deepEqual(await api('/sessions/codex%3Async'), session)
  assert.equal((await api('/search?type=message&q=' + encodeURIComponent('中文检索'))).length, 1)
})

test('重复提炼固定每条消息首选行与会话上限，审核、编辑和拒绝后仅接收新内容', async t => {
  const { api, root } = await fixture(t)
  const messages = Array.from({ length: 6 }, (_, i) => '决定采用方案' + i + '\n下一步检查样例' + i)
  const sync = async () => {
    writeSession(root, 'review', 'sandbox', messages)
    await api('/sync', { source: 'codex' })
  }
  const extract = () => api('/extract', { mode: 'offline' })
  await sync()
  assert.equal((await extract()).added, 4)
  const items = await api('/memories')
  assert.deepEqual(items.map(m => m.content).sort(), messages.slice(2).map(m => m.split('\n')[0]))
  await api('/memories/' + items[0].id, { action: 'approve' })
  await api('/memories/' + items[0].id, { action: 'edit', content: '已确认调整后的结论' })
  await api('/memories/' + items[1].id, { action: 'reject' })
  const reviewed = await api('/memories')
  assert.deepEqual(reviewed.map(m => m.status).sort(), ['active', 'candidate', 'candidate', 'forgotten'])
  assert.equal((await extract()).added, 0)
  await sync()
  assert.equal((await extract()).added, 0)
  assert.deepEqual(await api('/memories'), reviewed)
  const project = await api('/projects', { name: '调整归属' })
  await api('/sessions/codex%3Areview', { project_id: project.id })
  assert.equal((await extract()).added, 0)
  messages.push('下一步完成增量检查')
  await sync()
  assert.equal((await extract()).added, 1)
  assert.equal((await extract()).added, 0)
  assert.equal((await api('/memories')).length, 5)
})

test('Markdown 自动提炼重复同步不会逐批补出上限以外的行', async t => {
  const { api, root } = await fixture(t)
  writeFileSync(join(root, 'MEMORY.md'), Array.from({ length: 42 }, (_, i) => '合成偏好条目' + i).join('\n'))
  writeFileSync(join(root, 'USER.md'), '')
  const sync = () => api('/sync', { source: 'alma-md' })
  assert.equal((await sync()).runs[0].candidates_added, 40)
  assert.equal((await sync()).runs[0].candidates_added, 0)
  assert.equal((await api('/extract', {})).added, 0)
})

test('项目路径与别名规则覆盖自动归类，手动调整在重同步和合并后有效', async t => {
  const { api, root } = await fixture(t)
  const sync = () => api('/sync', { source: 'codex' })
  const session = id => api('/sessions/codex%3A' + id)
  writeSession(root, 'one', 'studio/sub', ['决定统一使用本地样例'])
  writeSession(root, 'two', 'other/ALIAS', ['下一步整理项目目录'])
  await sync()
  await api('/extract', {})
  const group = await api('/projects', { name: '工作组', paths: ['STUDIO/'], aliases: ['alias'] })
  assert.equal((await session('one')).project_id, group.id)
  assert.equal((await session('two')).project_id, group.id)
  assert.equal((await api('/memories?project_id=' + group.id)).length, 2)
  const manual = await api('/projects', { name: '手动归类' })
  await api('/sessions/codex%3Atwo', { project_id: manual.id })
  await api('/projects/' + group.id, { aliases: ['alias', 'alternate'] })
  writeSession(root, 'two', 'other/ALIAS', ['下一步整理项目目录', '补充说明'])
  writeSession(root, 'three', 'studio/sub', ['补充样例'])
  await sync()
  assert.equal((await session('three')).project_id, group.id)
  assert.equal((await session('two')).project_id, manual.id)
  assert.equal((await session('two')).pinned, 1)
  assert.equal((await api('/memories?project_id=' + manual.id)).length, 1)
  const merged = await api('/projects/' + group.id, { action: 'merge', target_id: manual.id })
  assert.ok(merged.aliases.includes('alternate'))
  assert.ok(merged.paths.includes('STUDIO/'))
  const projects = await api('/projects')
  assert.ok(!projects.some(p => p.id === group.id))
  assert.equal(projects.find(p => p.id === manual.id).by_source.codex, 3)
  assert.equal((await api('/memories?project_id=' + manual.id)).length, 2)
  assert.equal((await api('/extract', {})).added, 0)
})

test('升级旧索引保留已有项目，新路径规则合并后重新打开仍有效', t => {
  const filename = join(directory(t), 'legacy.db')
  const legacy = new DatabaseSync(filename)
  try {
    legacy.exec(`CREATE TABLE projects (
      id TEXT PRIMARY KEY, name TEXT, slug TEXT UNIQUE, description TEXT DEFAULT '',
      root_paths_json TEXT DEFAULT '[]', git_remote TEXT, aliases_json TEXT DEFAULT '[]',
      devices_json TEXT DEFAULT '[]', status TEXT DEFAULT 'active', created_at TEXT, updated_at TEXT
    );
    INSERT INTO projects(id,name,slug,root_paths_json) VALUES ('old','原项目','original','["old"]');
    PRAGMA user_version=1`)
  } finally { legacy.close() }
  const db = openDb(filename)
  try {
    assert.equal(db.prepare("SELECT name FROM projects WHERE id='old'").get().name, '原项目')
    assert.notEqual(assignProject(db, 'work/sub', 'fixture'), 'old')
    const group = saveProject(db, { name: '新项目', paths: ['WORK/'] })
    saveProject(db, { action: 'merge', target_id: 'old' }, group.id)
  } finally { db.close() }
  const reopened = openDb(filename)
  try {
    assert.equal(assignProject(reopened, 'work/sub', 'fixture'), 'old')
    assert.deepEqual(reopened.prepare('PRAGMA foreign_key_check').all(), [])
  } finally { reopened.close() }
})

test('自动创建的项目补充手动根路径后，同目录后续会话仍遵守规则', async t => {
  const { api, root } = await fixture(t)
  const sync = () => api('/sync', { source: 'codex' })
  writeSession(root, 'base', 'sample', ['项目目录'])
  writeSession(root, 'sub', 'work/nested', ['子目录'])
  await sync()
  const projectId = (await api('/sessions/codex%3Abase')).project_id
  await api('/projects/' + projectId, { paths: ['sample', 'work'] })
  assert.equal((await api('/sessions/codex%3Asub')).project_id, projectId)
  writeSession(root, 'new', 'work/nested', ['新增会话'])
  await sync()
  assert.equal((await api('/sessions/codex%3Anew')).project_id, projectId)
})

test('中文长短词、引号和 LIKE 通配符按字面量检索，只给实际返回的记忆计数', async t => {
  const { api, root } = await fixture(t)
  const content = '蓝鲸图谱含有 50%_! 和 "甲乙" 字样'
  writeSession(root, 'search', 'sandbox', [content])
  await api('/sync', { source: 'codex' })
  const memory = await api('/memories', { title: '图谱', content, source_session_id: 'codex:search' })
  const other = await api('/memories', { title: '对照样本', content: '其他检索内容' })
  const search = (q, filters = {}) => api('/search?' + new URLSearchParams({ q, ...filters }))
  const terms = ['鲸', '蓝鲸', '蓝鲸图谱', '%', '_', '!', '%_', '50%_!', '"甲乙"']
  for (const q of terms) {
    const hits = await search(q, { type: 'memory' })
    assert.deepEqual(hits.map(h => h.id), [memory.id])
    assert.ok(hits[0].snippet.includes(q))
    assert.equal((await search(q, { type: 'message', source: 'codex' })).length, 1)
  }
  assert.deepEqual(await search('鲸', { source: 'orca' }), [])
  assert.deepEqual(await search('蓝鲸图谱', { offset: 1, type: 'memory' }), [])
  assert.deepEqual(await search('图谱 OR 其他'), [])
  const detail = await api('/memories/' + memory.id)
  assert.equal(detail.hit_count, terms.length)
  assert.ok(detail.last_accessed_at)
  assert.equal((await api('/memories/' + other.id)).hit_count, 0)
})

test('Gemini 缺少全文索引提示摘要回退，来源失败保留先前数据且其余来源继续', async t => {
  const { api, paths, root } = await fixture(t)
  const source = new DatabaseSync(paths['gemini-cli'])
  try {
    source.exec(`CREATE TABLE conversation_summaries(conversation_id,title,preview);
      INSERT INTO conversation_summaries VALUES ('demo','标题','合成摘要')`)
  } finally { source.close() }
  const first = await api('/sync', { source: 'gemini-cli' })
  assert.equal(first.runs[0].status, 'partial')
  assert.ok(first.alerts.some(msg => /gemini-cli.*回退.*摘要/.test(msg)))
  writeFileSync(paths['gemini-cli'], 'invalid-fixture')
  writeSession(root, 'ok', 'sandbox', ['正常的会话'])
  const second = await api('/sync', { sources: ['gemini-cli', 'orca', 'codex'] })
  assert.deepEqual(second.runs.map(r => r.status), ['error', 'missing', 'healthy'])
  assert.equal(second.stats.sessions, 2)
  assert.equal((await api('/sessions/gemini-cli%3Ademo')).messages[0].content, '合成摘要')
  assert.equal(second.runs[2].added, 1)
  assert.ok(!JSON.stringify(second.alerts).includes('invalid-fixture'))
})

test('网关密钥仅存于内存，响应、持久化配置和导出均无密钥', async t => {
  const { api, db } = await fixture(t)
  const key = 'fixture-' + 'x'.repeat(24)
  const gateway = 'http://127.0.0.1:9000/v1'
  const settings = await api('/settings', { gateway, model: 'local-test', key })
  assert.equal(settings.has_key, true)
  assert.ok(!Object.hasOwn(settings, 'key'))
  const stored = db.prepare('SELECT value_json FROM sync_settings').all()
  assert.equal(JSON.parse(stored[0].value_json).gateway, gateway)
  assert.ok(!Object.hasOwn(JSON.parse(stored[0].value_json), 'key'))
  for (const value of [settings, stored, await api('/state'), await api('/bundle')]) {
    assert.ok(!JSON.stringify(value).includes(key))
  }
  await api('/settings', { gateway: gateway + '?key=' + key }, 400)
  await api('/settings', { gateway: 'http://user@127.0.0.1:9000/' }, 400)
  assert.equal((await api('/settings')).has_key, true)
  assert.equal((await api('/settings', { gateway: gateway + '/next' })).has_key, false)
})

test('Host 只允许回环地址，Origin 必须同源，拒绝跨站和非 JSON 写入', async t => {
  const { api, port } = await fixture(t)
  assert.equal((await api('/health')).ok, true)
  const local = 'localhost:' + port
  await api('/health', undefined, 200, { Host: local, Origin: 'http://' + local })
  const foreign = 'localhost.invalid:' + port
  await api('/health', undefined, 403, { Host: foreign, Origin: 'http://' + foreign })
  await api('/health', undefined, 403, { Origin: 'http://' + local })
  for (const Origin of ['null', '', 'https://127.0.0.1:' + port, 'http://127.0.0.1:1']) {
    await api('/projects', { name: '跨站请求' }, 403, { Origin })
  }
  await api('/projects', {}, 403, { 'Sec-Fetch-Site': 'cross-site' })
  await api('/projects', {}, 415, { 'Content-Type': 'text/plain' })
  assert.deepEqual((await api('/projects')).map(p => p.id), ['inbox'])
})

test('仅豁免完整 rollout 文件名，长令牌、凭据上下文与伪装文件名仍脱敏', () => {
  const stats = {}
  const token = 'z'.repeat(50)
  assert.equal(redact('sessions/' + rollout + ' ' + token, stats), 'sessions/' + rollout + ' [REDACTED]')
  assert.equal(stats.redactions, 1)
  const fractional = rollout.replace('05-', '05.123-')
  assert.equal(redact(fractional), fractional)
  assert.equal(redact('Bearer ' + rollout), '[REDACTED]')
  assert.equal(redact('token=' + rollout), '[REDACTED]')
  for (const value of [rollout.slice(0, -6), 'prefix' + rollout, rollout + '.bak', 'rollout-' + token + '.jsonl']) {
    assert.ok(redact(value).includes('[REDACTED]'))
  }
})
