import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { openDb } from '../server/db.js'
import { assignProject, saveProject } from '../server/projects.js'
import { extract } from '../server/extract.js'
import { createApp } from '../server/app.js'

function tempDir(t) {
  const dir = mkdtempSync(join(import.meta.dirname, '.test-fixes-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

test('observed root path does not swallow child project; .git worktree remote is resolved', t => {
  const root = tempDir(t)
  const parentDir = join(root, 'default')
  const childDir = join(parentDir, 'memory-hub')
  const mainRepo = join(root, 'art')
  const worktreeDir = join(root, 'worktrees', 'duo')
  const wtGitDir = join(mainRepo, '.git', 'worktrees', 'duo')
  // This fixture represents folders outside any repository. Stop discovery
  // before it reaches the developer's checkout and inherits its origin.
  mkdirSync(join(root, '.git'))
  mkdirSync(childDir, { recursive: true })
  mkdirSync(wtGitDir, { recursive: true })
  mkdirSync(worktreeDir, { recursive: true })
  writeFileSync(join(mainRepo, '.git', 'config'), '[remote "origin"]\n\turl = https://github.com/example/art-repo.git\n')
  writeFileSync(join(wtGitDir, 'commondir'), '../..\n')
  writeFileSync(join(worktreeDir, '.git'), `gitdir: ${wtGitDir}\n`)

  const db = openDb(':memory:')
  t.after(() => db.close())
  const parentId = assignProject(db, parentDir, 'pc')
  const childId = assignProject(db, childDir, 'pc')
  assert.notEqual(childId, parentId)

  const mainId = assignProject(db, mainRepo, 'pc')
  const wtId = assignProject(db, worktreeDir, 'pc')
  assert.equal(wtId, mainId)
  const art = db.prepare('SELECT git_remote FROM projects WHERE id=?').get(mainId)
  assert.equal(art.git_remote, 'github.com/example/art-repo')

  // Explicit rule still captures nested paths.
  const explicit = saveProject(db, { name: 'umbrella', paths: [parentDir] })
  assert.equal(assignProject(db, join(parentDir, 'notes'), 'pc'), explicit.id)
})

test('webdav_user persists across restart and env creds are isolated by origin', async () => {
  const root = mkdtempSync(join(import.meta.dirname, '.test-fixes-'))
  const dbPath = join(root, 'hub.db')
  const gwDb = join(root, 'gw.db')
  const prevEnv = {
    url: process.env.MEMORY_HUB_WEBDAV_URL,
    user: process.env.MEMORY_HUB_WEBDAV_USERNAME,
    pass: process.env.MEMORY_HUB_WEBDAV_PASSWORD,
  }
  const closeServer = async (app, server) => {
    server.closeAllConnections()
    await new Promise(r => server.close(r))
    app.locals.db.close()
  }
  try {
    // Case 1: persist webdav_user across restart
    const app1 = createApp({ filename: dbPath })
    const s1 = app1.listen(0, '127.0.0.1')
    try {
      await once(s1, 'listening')
      const base1 = `http://127.0.0.1:${s1.address().port}`
      const post1 = await fetch(base1 + '/api/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: base1, Connection: 'close' },
        body: JSON.stringify({ webdav_url: 'http://127.0.0.1:4199/dav/', webdav_path: 'team.json', webdav_user: 'alice' }),
      })
      assert.equal(post1.status, 200)
      await post1.text()
    } finally { await closeServer(app1, s1) }

    process.env.MEMORY_HUB_WEBDAV_URL = 'http://127.0.0.1:4299/dav/'
    process.env.MEMORY_HUB_WEBDAV_USERNAME = 'env-user'
    process.env.MEMORY_HUB_WEBDAV_PASSWORD = 'env-password-secret'

    const app2 = createApp({ filename: dbPath })
    const s2 = app2.listen(0, '127.0.0.1')
    try {
      await once(s2, 'listening')
      const res2 = await fetch(`http://127.0.0.1:${s2.address().port}/api/settings`, { headers: { Connection: 'close' } })
      const got2 = await res2.json()
      assert.equal(got2.webdav_user, 'alice')
      assert.equal(got2.has_password, false, 'env password must not leak to different origin')
    } finally { await closeServer(app2, s2) }

    // Case 2: gateway-only settings do not wipe env WebDAV creds on fresh DB
    const app3 = createApp({ filename: gwDb })
    const s3 = app3.listen(0, '127.0.0.1')
    try {
      await once(s3, 'listening')
      const base3 = `http://127.0.0.1:${s3.address().port}`
      const post3 = await fetch(base3 + '/api/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: base3, Connection: 'close' },
        body: JSON.stringify({ gateway: 'http://127.0.0.1:9999/v1', model: 'local' }),
      })
      assert.equal(post3.status, 200)
      await post3.text()
    } finally { await closeServer(app3, s3) }

    const app4 = createApp({ filename: gwDb })
    const s4 = app4.listen(0, '127.0.0.1')
    try {
      await once(s4, 'listening')
      const res4 = await fetch(`http://127.0.0.1:${s4.address().port}/api/settings`, { headers: { Connection: 'close' } })
      const got4 = await res4.json()
      assert.equal(got4.configured, true)
      assert.equal(got4.has_password, true)
    } finally { await closeServer(app4, s4) }
  } finally {
    for (const [k, v] of [['MEMORY_HUB_WEBDAV_URL', prevEnv.url], ['MEMORY_HUB_WEBDAV_USERNAME', prevEnv.user], ['MEMORY_HUB_WEBDAV_PASSWORD', prevEnv.pass]]) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
    rmSync(root, { recursive: true, force: true })
  }
})

test('extract cleans markdown titles and preserves parent label for sub-bullets', t => {
  const db = openDb(':memory:')
  t.after(() => db.close())
  const ts = new Date().toISOString()
  db.prepare(`INSERT INTO sessions(id,source,external_id,project_id,title,message_count,started_at,updated_at,content_hash)
    VALUES('alma-md:MEMORY.md','alma-md','MEMORY.md','inbox','MEMORY.md',1,?,?,?)`).run(ts, ts, 'h')
  db.prepare(`INSERT INTO messages(id,session_id,seq,role,content,timestamp,token_estimate)
    VALUES('m1','alma-md:MEMORY.md',0,'user',?,?,50)`).run([
    '## 协作偏好',
    '- **默认禁用某系列模型**：除非用户明确指定，否则不要选用某系列模型（如 Model Alpha / Model Beta）。',
    '- **主用模型**：主脑/常用模型为 **Model Neon**（`gateway:cli/model-neon`）。',
    '- **执行模型（Model Astra）**：派发具体执行任务给 **Model Astra**',
    '  - 需将 reasoning effort 设为 `medium` 或 `high` 以保证可用性；',
    '  - 它是定位明确的辅助角色，派发前必须拆解步骤、输入输出与验收标准。',
    '- **一次只传一首（每个 `prepare` 计划只放 1 首曲目）**：本机 `tool-name` 的 `executor.py` 在单次登录会话里复用同一个 `loginId` 会失败。',
  ].join('\n'), ts)

  const res = extract(db, { source: 'alma-md' })
  assert.equal(res.added, 6)
  const titles = db.prepare('SELECT title FROM memories ORDER BY rowid').all().map(r => r.title)
  for (const title of titles) {
    assert.ok(!title.includes('`'), `unexpected backtick in title: ${title}`)
    assert.ok(title.split('（').length === title.split('）').length, `unbalanced parens in title: ${title}`)
  }
  assert.equal(titles[0], '默认禁用某系列模型')
  assert.match(titles[3], /^执行模型 · /)
  assert.match(titles[4], /^执行模型 · /)
  assert.equal(titles[5], '一次只传一首（每个 prepare 计划只放 1 首曲目）')
})

test('gateway refine parses fenced json code block cleanly', async t => {
  const remote = createServer(async (_req, res) => {
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify({ choices: [{ message: { content: '```json\n[{"i":0,"title":" fenced 标题"}]\n```' } }] }))
  }).listen(0, '127.0.0.1')
  await once(remote, 'listening')
  t.after(async () => {
    remote.closeAllConnections()
    await new Promise(r => remote.close(r))
  })
  const app = createApp({ filename: ':memory:' })
  const server = app.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(async () => {
    server.closeAllConnections()
    await new Promise(r => server.close(r))
    app.locals.db.close()
  })
  const ts = new Date().toISOString()
  app.locals.db.prepare(`INSERT INTO sessions(id,source,external_id,project_id,title,message_count,started_at,updated_at,content_hash)
    VALUES('codex:f1','codex','f1','inbox','f1',1,?,?,?)`).run(ts, ts, 'h1')
  app.locals.db.prepare(`INSERT INTO messages(id,session_id,seq,role,content,timestamp,token_estimate)
    VALUES('f1m1','codex:f1',0,'user','决定使用围栏解析测试样例',?,10)`).run(ts)
  const base = `http://127.0.0.1:${server.address().port}`
  await fetch(base + '/api/settings', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: base },
    body: JSON.stringify({ gateway: `http://127.0.0.1:${remote.address().port}/v1`, model: 'local-test' }),
  })
  const out = await (await fetch(base + '/api/extract', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: base },
    body: JSON.stringify({ mode: 'gateway' }),
  })).json()
  assert.equal(out.added, 1)
  const row = app.locals.db.prepare('SELECT title, origin_flag FROM memories LIMIT 1').get()
  assert.equal(row.title, 'fenced 标题')
  assert.equal(row.origin_flag, 'llm')
})
