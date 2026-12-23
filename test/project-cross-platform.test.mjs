import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDb } from '../server/db.js'
import { assignProject, saveProject } from '../server/projects.js'
import { createVersioning } from '../server/versioning.mjs'
import { sourcePaths } from '../server/adapters/index.js'
import { registerLocations } from '../server/locations.mjs'

test('独立数据库与单库下同名无远端目录不再串项目，同 Git 远端可合并', t => {
  const winDb = openDb(':memory:')
  const macDb = openDb(':memory:')
  t.after(() => { winDb.close(); macDb.close() })

  const pWin = assignProject(winDb, 'C:/__mh_dummy__/one/demo', 'WIN-PC')
  const pMac = assignProject(macDb, '/Users/__mh_dummy__/two/demo', 'MAC-MINI')
  const pWinOther = assignProject(winDb, 'D:/__mh_dummy__/three/demo', 'WIN-PC')
  assert.notEqual(pWin, pMac)
  assert.notEqual(pWin, pWinOther)

  // Bundles carrying both projects keep them isolated without false merging.
  const vw = createVersioning(winDb)
  const vm = createVersioning(macDb)
  vw.create({ project_id: pWin, title: 'Win note', content: 'windows path rule' })
  vm.create({ project_id: pMac, title: 'Mac note', content: 'mac path rule' })
  const imported = vw.importBundle(vm.exportBundle(), { preview: false })
  assert.equal(imported.added, 1)
  assert.equal(winDb.prepare("SELECT count(*) n FROM projects WHERE id!='inbox'").get().n, 3)

  // Same Git remote merges across worktree and clone.
  const dir = mkdtempSync(join(tmpdir(), 'mh-xplat-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const mainRepo = join(dir, 'repo-main')
  const wtRepo = join(dir, 'repo-wt')
  const subDir = join(mainRepo, 'packages', 'ui')
  const wtGit = join(mainRepo, '.git', 'worktrees', 'wt')
  mkdirSync(subDir, { recursive: true })
  mkdirSync(wtGit, { recursive: true })
  mkdirSync(wtRepo, { recursive: true })
  writeFileSync(join(mainRepo, '.git', 'config'), '[remote "origin"]\n\turl = git@github.com:Example/Shared.git\n')
  writeFileSync(join(wtGit, 'commondir'), '../..\n')
  writeFileSync(join(wtRepo, '.git'), `gitdir: ${wtGit}\n`)
  const mainId = assignProject(winDb, subDir, 'WIN-PC')
  const wtId = assignProject(winDb, wtRepo, 'WIN-PC')
  assert.equal(wtId, mainId)

  // Explicit path rules override automatic assignment and persist after edits.
  const umbrella = saveProject(winDb, { name: 'Umbrella', paths: ['C:/__mh_dummy__/umbrella'] })
  assert.equal(assignProject(winDb, 'C:/__mh_dummy__/umbrella/sub', 'WIN-PC'), umbrella.id)

  // Resume pack must succeed with localRoots passed properly.
  const pack = vw.resume(mainId)
  assert.equal(pack.project.id, mainId)
  assert.ok(Array.isArray(pack.paths))
})

test('跨平台 sourcePaths 与 macOS Finder / Linux xdg-open 参数生成安全准确', async () => {
  const mac = sourcePaths({ platform: 'darwin', home: '/Users/demo', env: {}, includeOptional: true })
  assert.equal(mac.alma, '/Users/demo/Library/Application Support/alma/chat_threads.db')
  assert.equal(mac.orca, '/Users/demo/Library/Application Support/orca/agent-session-domain.db')
  assert.equal(mac['claude-code'], '/Users/demo/.claude/projects')
  assert.equal(mac['gemini-native'], '/Users/demo/.gemini/tmp')

  const linux = sourcePaths({ platform: 'linux', home: '/home/demo', env: { XDG_CONFIG_HOME: '/xdg' } })
  assert.equal(linux.alma, '/xdg/alma/chat_threads.db')
  assert.equal(linux.orca, '/xdg/orca/agent-session-domain.db')

  const db = openDb(':memory:')
  try {
    const now = '2026-12-24T00:00:00.000Z'
    db.prepare(`INSERT INTO projects(id,name,slug,root_paths_json,devices_json,created_at,updated_at)
      VALUES('p1','mac-proj','mac-proj','["/Users/demo/work"]','["MAC-TEST"]',?,?)`).run(now, now)
    db.prepare(`INSERT INTO sessions(id,source,external_id,project_id,title,cwd,raw_path,message_count,content_hash)
      VALUES('claude-code:s1','claude-code','s1','p1','t','/Users/demo/work','/Users/demo/.claude/projects/p/a.jsonl',0,'h')`).run()
    const launched = []
    const handlers = {}
    const fakeMac = {
      platform: 'darwin',
      supported: true,
      stat: p => ({ isSymbolicLink: () => false, isDirectory: () => !p.endsWith('.jsonl'), isFile: () => p.endsWith('.jsonl') }),
      launch: async args => { launched.push(args) },
    }
    registerLocations({ db, v: createVersioning(db), get: (p, f) => { handlers['GET ' + p] = f }, post: (p, f) => { handlers['POST ' + p] = f }, system: fakeMac })
    const info = await handlers['GET /locations']({ query: { type: 'session', id: 'claude-code:s1' } })
    assert.equal(info.source, 'claude-code')
    assert.equal(info.entries[0].available, true)
    await handlers['POST /locations/open']({ query: {}, body: { type: 'session', id: 'claude-code:s1', index: 0, token: info.entries[0].token } })
    assert.deepEqual(launched[0], ['-R', '/Users/demo/.claude/projects/p/a.jsonl'])
    // Windows path must never be opened on macOS.
    db.prepare(`INSERT INTO sessions(id,source,external_id,project_id,title,cwd,raw_path,message_count,content_hash)
      VALUES('codex:w1','codex','w1','p1','t','C:\\win\\proj','C:\\win\\proj\\a.jsonl',0,'h')`).run()
    const winInfo = await handlers['GET /locations']({ query: { type: 'session', id: 'codex:w1' } })
    assert.equal(winInfo.entries[0].available, false)
  } finally { db.close() }
})
