import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'
import { scanStrings } from '../server/audit.mjs'
import { openDb } from '../server/db.js'
import { saveProject } from '../server/projects.js'
import { sanitize } from '../server/redact.js'
import { createVersioning } from '../server/versioning.mjs'
import { parseCall, tools } from '../server/mcp/tools.ts'

const root = fileURLToPath(new URL('../', import.meta.url))
const methods = ['memory_search', 'memory_list', 'memory_add', 'memory_update', 'memory_supersede',
  'memory_conflicts', 'project_list', 'project_resume_pack', 'session_search', 'coverage_report']

test('工具清单、入参白名单和操作间约束', () => {
  assert.deepEqual(tools.map(t => t.name).sort(), methods.slice().sort())
  const valid = (name: string, args: unknown) => !!parseCall({ name, arguments: args })
  for (const value of [null, [], '', 0, false, {}, { query: ' ' }, { query: 'x', limit: 0 },
    { query: 'x', offset: -1 }, { query: 'x', limit: '10' }, { query: 'x', limit: 101 },
    { query: 'x', status: 'all' }, { query: 'x', constructor: 'x' }, JSON.parse('{"query":"x","__proto__":{}}')]) {
    assert.equal(valid('memory_search', value), false)
  }
  assert.equal(valid('memory_add', { title: '标题', content: '正文', status: 'forgotten' }), false)
  assert.equal(valid('memory_update', { id: 'x', reason: '空修改' }), false)
  assert.equal(valid('memory_update', { id: 'x', content: '修改', project_id: 'other' }), false)
  assert.equal(valid('memory_supersede', { id: 'x', replacement_id: 'x' }), false)
  assert.equal(valid('memory_supersede', { id: 'x', replacement_id: 'y', title: '歧义' }), false)
  assert.equal(valid('memory_supersede', { id: 'x', title: '新', content: '替代' }), true)
  assert.equal(valid('memory_search', { query: '寸', offset: 0, limit: 1 }), true)
})

function fakePem(payload: string) {
  const boundary = (edge: 'BEGIN' | 'END') => `-----${edge} PRIVATE KEY-----`
  return [boundary('BEGIN'), payload, boundary('END')].join('\n')
}

test('审计命中一次合成 PEM，脱敏移除整个区块并保留后文', () => {
  const placeholder = randomUUID().replaceAll('-', '')
  const input = `${fakePem(placeholder)}\n后文`
  assert.ok(input.includes(placeholder))
  assert.equal(scanStrings([input]).privateKeys, 1)

  const cleaned = sanitize(input)
  assert.equal(scanStrings([cleaned]).privateKeys, 0)
  assert.ok(!cleaned.includes(placeholder))
  assert.ok(cleaned === '[REDACTED]\n后文')
})

function run(dir: string, dbPath: string, requests: object[], canaries: string[]) {
  const input = [
    { id: 'init', method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'fixture', version: '1' } } },
    { method: 'notifications/initialized' },
    ...requests.map((params, id) => ({ id, method: 'tools/call', params }))
  ].map(r => JSON.stringify({ jsonrpc: '2.0', ...r })).join('\n') + '\n'
  const proc = spawnSync(process.execPath, [join(root, 'server/mcp.ts')], {
    cwd: dir, env: { MEMORY_HUB_DB: dbPath }, input, encoding: 'utf8', timeout: 15000, windowsHide: true
  })
  assert.ok(!canaries.some(c => proc.stdout?.includes(c) || proc.stderr?.includes(c)), '标准流发现未脱敏内容')
  assert.equal(proc.status, 0, 'MCP 子进程启动、响应或退出失败')
  const lines = proc.stdout.trimEnd().split('\n')
  assert.equal(lines.length, requests.length + 1)
  assert.equal(JSON.parse(lines.shift()!).result.protocolVersion, '2025-11-25')
  return lines.map((line, i) => {
    const { id, jsonrpc, result } = JSON.parse(line)
    assert.equal(id, i)
    assert.equal(jsonrpc, '2.0')
    assert.equal(result?.content?.[0]?.type, 'text', `工具请求 ${i} 未得到结果`)
    return result.isError ? null : JSON.parse(result.content[0].text)
  })
}

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(root, '.test-mcp-'))
  const dbPath = join(dir, 'fixture.db')
  const db = openDb(dbPath)
  t.after(() => {
    db.close()
    rmSync(dir, { recursive: true, force: true, maxRetries: 4 })
  })
  return { dir, dbPath, db, versions: createVersioning(db) }
}

test('MCP 接续包每次只计入实际返回的记忆，重复召回不再减少冷记忆', t => {
  const { dir, dbPath, db, versions } = fixture(t)
  const project_id = 'inbox'
  const old = versions.create({ project_id, title: '方案', content: '旧方案' })
  const current = versions.action(old.id, 'supersede', { content: '新方案' })
  const task = versions.create({ project_id, title: '待办', content: '复核方案', category: 'task' })
  versions.create({ project_id, title: '候选', content: '待审核', status: 'candidate' })
  const forgotten = versions.create({ project_id, title: '草稿', content: '作废' })
  versions.action(forgotten.id, 'forget')
  versions.create({ project_id, title: '尺寸', content: '宽度 1200px' })
  versions.create({ project_id, title: '尺寸', content: '宽度 1600px' })
  const other = saveProject(db, { name: '其他项目' })
  versions.create({ project_id: other.id, title: '方案', content: '其他方案' })

  const accessed = db.prepare(`SELECT id, hit_count, last_accessed_at FROM memories
    WHERE hit_count <> 0 OR last_accessed_at IS NOT NULL ORDER BY id`)
  assert.equal(versions.resume(project_id).sources.length, 2)
  assert.deepEqual(accessed.all(), [])

  const expected = [current.id, task.id].sort()
  const coverage = { name: 'coverage_report' }
  const resume = { name: 'project_resume_pack', arguments: { project_id } }
  for (const count of [1, 2]) {
    const started = Date.now()
    const [before, pack, after] = run(dir, dbPath, [coverage, resume, coverage], [])
    assert.equal(before.stats.cold, count === 1 ? 5 : 3)
    assert.equal(after.stats.cold, 3)
    assert.equal(pack.conflicts.length, 1)
    assert.deepEqual(pack.sources.map((s: { memory_id: string }) => s.memory_id).sort(), expected)
    const rows = accessed.all()
    assert.deepEqual(rows.map(row => row.id), expected)
    for (const row of rows) {
      assert.equal(row.hit_count, count)
      const at = Date.parse(String(row.last_accessed_at))
      assert.ok(at >= started && at <= Date.now())
    }
  }
})

test('真实 stdio 全部十项工具、FTS5 召回、冲突及版本的持久化与双向脱敏', t => {
  const { dir, dbPath, db, versions } = fixture(t)
  const canaries = Array.from({ length: 8 }, () => randomUUID().replaceAll('-', ''))
  const [api, auth, google, git, pem, pass, opaque, legacy] = canaries
  const dirty = [`sk-${api}`, `Bearer ${auth}`, `AIza${google}`, `ghp_${git}`,
    fakePem(pem), `password=${pass}`, opaque.repeat(2)].join('\n')
  const project_id = 'inbox'
  const base = { title: '输出尺寸', content: '图片宽度 1200px', topic_key: 'image.size', project_id }
  const old = versions.create(base)
  const newer = versions.create({ ...base, content: '图片宽度 1600px' })
  const other = versions.create({ title: '全局', content: '图片宽度 800px' })
  const change = versions.create({ project_id, title: '发布', content: '第一版', category: 'task' })
  db.prepare(`INSERT INTO sessions (id,source,external_id,project_id,title,message_count,content_hash)
    VALUES ('codex:seed','codex','seed',?,'测试会话',1,'hash')`).run(project_id)
  db.prepare(`INSERT INTO messages (id,session_id,seq,role,content,token_estimate)
    VALUES ('msg-seed','codex:seed',0,'user','构建通过 AlphaBeta',3)`).run()
  // Deliberately bypass ingestion for one legacy row. Output filtering must stand on its own.
  db.prepare('UPDATE projects SET description=? WHERE id=?').run(`Bearer ${legacy}`, project_id)
  const call = (name: string, args = {}) => ({ name, arguments: args })
  const requests = [
    call('project_list'),
    call('memory_search', { project_id, query: '宽' }),
    call('memory_search', { project_id, query: '宽度', limit: 1 }),
    call('memory_search', { project_id, query: '图片宽度' }),
    call('memory_search', { query: '" OR *' }),
    call('memory_search', { query: '%' }),
    call('session_search', { project_id, query: '构建', source: 'codex' }),
    call('session_search', { query: 'alphabeta' }),
    call('memory_conflicts', { project_id }),
    call('memory_supersede', { id: old.id, replacement_id: newer.id, reason: `新规格 ${dirty}` }),
    call('memory_list', { status: 'superseded', project_id }),
    call('memory_update', { id: change.id, expected_rev_id: change.current_rev_id, content: `第二版 ${dirty}` }),
    call('memory_update', { id: change.id, expected_rev_id: change.current_rev_id, content: '不应覆盖' }),
    call('memory_add', { project_id, title: `工作流 ${dirty}`, content: `Launch sequence ${dirty}`,
      source_message_id: 'msg-seed', category: 'workflow', reason: dirty }),
    call('memory_search', { project_id, query: 'launch', category: 'workflow', source: 'codex' }),
    call('project_resume_pack', { project_id }),
    call('coverage_report'),
    call('memory_conflicts', { project_id }),
    call('memory_supersede', { id: newer.id, title: '最新尺寸', content: '图片宽度 2000px' }),
    call('memory_supersede', { id: other.id, replacement_id: change.id }),
    call('memory_search', { project_id, query: '宽度' })
  ]
  const [projects, one, two, long, operators, wildcard, cn, en, conflicts, next, inactive,
    updated, stale, added, matches, resume, report, closed, replacement, crossScope, final] = run(dir, dbPath, requests, canaries)
  assert.ok(projects.some((p: { id: string, description: string }) => p.id === project_id && p.description.includes('[REDACTED]')))
  assert.deepEqual([one.length, two.length, long.length, operators.length, wildcard.length], [2, 1, 2, 0, 0])
  assert.equal(long.reduce((sum: number, r: { hit_count: number }) => sum + r.hit_count, 0), 5)
  assert.equal(db.prepare('SELECT hit_count FROM memories WHERE id=?').get(other.id)?.hit_count, 0)
  assert.equal(cn[0].session_id, 'codex:seed')
  assert.equal(en[0].session_id, cn[0].session_id)
  assert.equal(conflicts.length, 1)
  assert.equal(next.id, newer.id)
  assert.equal(inactive[0].superseded_by_id, newer.id)
  assert.equal(updated.rev_count, 2)
  assert.equal(stale, null)
  const history = versions.revisions(change.id)
  assert.equal(history.length, 2)
  assert.equal(history[0].author_agent, 'mcp')
  assert.equal(history[0].parent_rev_id, change.current_rev_id)
  const diff: { lines: { type: string, text: string }[] } = versions.diff(change.id, change.current_rev_id, updated.current_rev_id)
  assert.ok(diff.lines.some(line => line.type === 'remove' && line.text === '第一版'))
  assert.ok(diff.lines.some(line => line.type === 'add' && line.text.includes('第二版')))
  const reverted = versions.action(change.id, 'revert', { rev_id: change.current_rev_id, reason: '复核 MCP 修改' })
  assert.equal(reverted.content, '第一版')
  assert.equal(reverted.rev_count, 3)
  assert.deepEqual(versions.revisions(change.id).slice(1), history)
  assert.ok(added.content.includes('[REDACTED]'))
  assert.equal(added.source_session_id, 'codex:seed')
  assert.equal(matches[0].id, added.id)
  assert.ok(resume.markdown.includes('1600px'))
  assert.equal(report.stats.messages, 1)
  assert.equal(closed.length, 0)
  assert.equal(replacement.project_id, project_id)
  assert.equal(crossScope, null)
  assert.equal(final.length, 1)
  assert.equal(final[0].id, replacement.id)
  const logs = db.prepare('SELECT * FROM mcp_calls ORDER BY id').all()
  assert.deepEqual(logs.map(r => r.tool), requests.map(r => r.name))
  assert.equal(logs.filter(r => !r.ok).length, 2)
  assert.ok(!JSON.stringify(logs).includes('Launch sequence'))
  db.prepare("UPDATE projects SET description='' WHERE id=?").run(project_id)
  for (const table of ['memories', 'memory_revisions', 'revision_details', 'mcp_calls', 'memory_conflicts']) {
    const saved = JSON.stringify(db.prepare(`SELECT * FROM ${table}`).all())
    assert.ok(!canaries.some(c => saved.includes(c)), `表 ${table} 有未脱敏内容`)
  }
  const bundle = JSON.stringify(versions.exportBundle())
  assert.ok(!canaries.some(c => bundle.includes(c)), '同步包发现未脱敏内容')
})
