// Run with node tests/continuity-browser.mjs. All HTTP is fulfilled in Playwright.
// No listener, application service, client directories, real clipboard or gateway.
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { chromium } from 'playwright-core'
import { build } from 'vite'
import { allSources, openDb } from '../server/db.js'
import { coverage, memories } from '../server/queries.js'
import { createVersioning } from '../server/versioning.mjs'

const executablePath = [process.env.CHROME_PATH, chromium.executablePath(),
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  '/usr/bin/chromium', '/usr/bin/google-chrome', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
].find(p => p && existsSync(p))
assert.ok(executablePath, '请设置 CHROME_PATH 指向 Chromium')
const root = resolve(import.meta.dirname, '..')
const { output } = await build({ configFile: resolve(root, 'vite.config.mjs'), root: resolve(root, 'web'),
  logLevel: 'error', build: { write: false } })
const assets = new Map(output.map(file => ['/' + file.fileName, file.code ?? file.source]))
const origin = 'http://127.0.0.1:43129'
const invitation = 'test-invitation-' + 'a'.repeat(280)
const laptop = { id: 'new-1', name: '测试笔记本' }
const now = () => new Date().toISOString()

function fixture(db) {
  const history = createVersioning(db)
  history.create({ title: '测试初始记录', content: '编辑前正文' })
  const auto = { enabled: false, autoRemember: false, rememberedDecisions: 0, sources: [], idleMinutes: 15, lastScanAt: null, lastChangeAt: null,
    lastOrganizedAt: null, pendingSessions: 0, running: false, lastError: null, addedCandidates: 0, revision: 1 }
  const devices = { enabled: false, deviceName: '测试台式机', peers: [], pending: [], lastError: null }
  const agents = [
    { client: 'codex', installed: false, foreign: false, lastReadAt: null, lastReadCount: null },
    { client: 'gemini', installed: false, foreign: false, lastReadAt: null, lastReadCount: null },
    { client: 'claude', installed: false, foreign: false, lastReadAt: null, lastReadCount: null },
    { client: 'alma', installed: false, lastReadAt: null, lastReadCount: null },
  ]
  const projects = [{ id: 'proj-demo', name: '决策测试项目', description: '', paths: ['C:/demo/project'], aliases: [], session_count: 1, memory_count: 1, updated_at: now(), latest_session: null }]
  const projectList = []
  const openConflicts = []
  const posts = [], unexpected = []
  const missing = new Set()
  const agentGets = []
  function addCandidate(title) {
    history.create({ title, content: '仅用于浏览器验收', status: 'candidate' })
    auto.revision++
  }
  function addPeerMemory(title) {
    history.create({ title, content: '来自测试笔记本', status: 'candidate' })
  }
  function addAutoDecision(title, topic = 'package.manager') {
    if (!projectList.length) {
      db.prepare("INSERT OR IGNORE INTO projects(id,name,slug,description,root_paths_json,aliases_json,devices_json,status,created_at,updated_at) VALUES(?,?,?,?,?,?,?,'active',?,?)")
        .run('proj-demo', '决策测试项目', 'proj-demo', '', '["C:/demo/project"]', '[]', '[]', now(), now())
      projectList.push(...projects)
    }
    const row = history.create({
      title, content: '统一使用 pnpm workspace', project_id: 'proj-demo', topic_key: topic,
      category: 'project', scope: 'project', status: 'active',
      origin_flag: 'heuristic', author_agent: 'memory-hub:auto', reason: '自动记住明确的项目决定',
    })
    auto.rememberedDecisions++
    auto.revision++
    return row
  }
  async function respond(route) {
    const req = route.request(), url = new URL(req.url()), path = url.pathname
    const json = (value, status = 200) => route.fulfill({ status, json: value })
    if (url.origin !== origin) {
      unexpected.push(url.origin)
      return route.abort()
    }
    if (!path.startsWith('/api/')) {
      const file = path === '/' ? '/index.html' : path
      if (!assets.has(file)) return route.fulfill({ status: 204 })
      const contentType = file.endsWith('.js') ? 'text/javascript' : file.endsWith('.css') ? 'text/css' : 'text/html'
      return route.fulfill({ body: assets.get(file), contentType: contentType + '; charset=utf-8' })
    }
    const body = req.method() === 'POST' ? req.postDataJSON() : null
    if (body) posts.push({ path, body })
    if (missing.has(path)) return json({ error: '接口不存在' }, 404)
    if (path === '/api/state') return json({ ...coverage(db), projects: projectList, memories: memories(db), conflicts: openConflicts, settings: {} })
    if (/^\/api\/memories\/[^/]+$/.test(path) && !body) {
      const id = decodeURIComponent(path.split('/').pop())
      const row = memories(db, { id })[0]
      if (!row) return json({ error: '记忆不存在' }, 404)
      return json({ ...row, revisions: history.revisions(id) })
    }
    if (path === '/api/agents/context' && body) {
      return json({ projectName: '决策测试项目', memories: [{ project_id: 'proj-demo', category: 'project', title: '包管理器统一使用 pnpm', content: '统一使用 pnpm workspace' }], context: '', masked: false })
    }
    if (path === '/api/agents') {
      if (body) {
        const entry = agents.find(item => item.client === body.client)
        if (!entry) return json({ error: '未知客户端' }, 400)
        entry.installed = body.action === 'enable'
        if (body.action === 'enable') delete entry.outdated
        else {
          delete entry.outdated
          entry.lastReadAt = null
          entry.lastReadCount = null
        }
        return json({ ...entry })
      }
      agentGets.push(Date.now())
      return json(agents)
    }
    if (path === '/api/backups') return json({ enabled: false, running: false, history: [] })
    if (path === '/api/locations') return json({ entries: [] })
    if (/^\/api\/memories\/[^/]+\/source$/.test(path)) return json({})
    if (path === '/api/gateway/status') return json({
      checkedAt: now(),
      subscriptions: [
        { provider: 'ChatGPT / Codex', status: 'reported', readAt: now(), windows: [{ remaining: 68.5, resetsAt: new Date(Date.now() + 7200e3).toISOString() }] },
        { provider: 'Gemini', status: 'unknown', readAt: null, windows: [] },
        { provider: 'Claude', status: 'error', readAt: null, windows: [] },
      ],
      quotaError: null,
      usage: { calls: 42, errors: 1, retried: 0, since: now() },
      usageError: null,
    })
    if (path === '/api/continuity') {
      if (body?.action === 'scan') Object.assign(auto, { lastScanAt: now(), lastChangeAt: now(), pendingSessions: 2,
        nextOrganizeAt: new Date(Date.now() + auto.idleMinutes * 60000).toISOString() })
      else if (body?.action === 'organize') {
        Object.assign(auto, { lastOrganizedAt: now(), pendingSessions: 0, addedCandidates: 1 })
        addCandidate('阶段整理候选')
      } else if (body) Object.assign(auto, body)
      return json(auto)
    }
    if (path === '/api/peers') {
      if (!body) return json(devices)
      switch (body.action) {
        case 'invite':
          devices.enabled = true
          return json({ ...devices, invitation, expiresAt: new Date(Date.now() + 600000).toISOString() })
        case 'join':
          if (body.invitation !== invitation) return json({ error: '邀请已失效，请重新生成' }, 400)
          devices.enabled = true
          break
        case 'approve': {
          const item = devices.pending.find(p => p.id === body.id)
          devices.pending = devices.pending.filter(p => p.id !== body.id)
          if (item) devices.peers.push({ ...item, online: true, lastSyncAt: now(), lastError: null })
          break
        }
        case 'reject': devices.pending = devices.pending.filter(p => p.id !== body.id); break
        case 'sync': devices.peers[0].lastError = '无法连接到测试设备'; break
        case 'revoke': devices.peers = devices.peers.filter(p => p.id !== body.id); break
        case 'disable': Object.assign(devices, { enabled: false, pending: [] }); break
        default: unexpected.push(body.action)
      }
      return json(devices)
    }
    unexpected.push(`${req.method()} ${path}`)
    return json({ error: '隔离测试未配置此请求' }, 404)
  }
  return { auto, devices, agents, openConflicts, agentGets, posts, missing, unexpected, addCandidate, addPeerMemory, addAutoDecision, respond }
}

async function verifyLayout(page, width, theme) {
  await page.setViewportSize({ width, height: width < 700 ? 844 : 960 })
  await page.evaluate(() => document.fonts.ready)
  const result = await page.evaluate(() => {
    const root = document.documentElement
    const clipped = [...document.querySelectorAll('main button, main input, main textarea')].filter(node => {
      const box = node.getBoundingClientRect()
      return box.width > 1 && (box.left < -1 || box.right > innerWidth + 1)
    }).map(node => node.innerText || node.name)
    return { theme: root.dataset.theme, overflow: root.scrollWidth > innerWidth + 1, clipped }
  })
  assert.deepEqual(result, { theme, overflow: false, clipped: [] }, `${width}px · ${JSON.stringify(result)}`)
}

const browser = await chromium.launch({ executablePath, headless: true })
const db = openDb(':memory:')
try {
  const { auto, devices, agents, openConflicts, agentGets, posts, missing, unexpected, addCandidate, addPeerMemory, addAutoDecision, respond } = fixture(db)
  const context = await browser.newContext({ viewport: { width: 1440, height: 960 }, locale: 'zh-CN',
    colorScheme: 'light', reducedMotion: 'reduce', serviceWorkers: 'block' })
  await context.route('**/*', respond)
  await context.addInitScript(() => Object.defineProperty(navigator, 'clipboard', {
    value: { writeText: async value => { window.testClipboard = value } },
  }))
  const page = await context.newPage()
  page.on('pageerror', err => unexpected.push(err.message))
  page.setDefaultTimeout(8500)
  const button = name => page.getByRole('button', { name, exact: true })
  const check = name => page.getByRole('checkbox', { name, exact: true })
  const entry = button('同步状态')
  const settings = page.getByRole('group', { name: '同步状态' })
  const poll = () => page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')))
  const expectPost = (path, body) => assert.deepEqual(posts.at(-1), { path: '/api/' + path, body })
  await page.goto(origin + '/#memories')
  await entry.getByText(/自动导入未开启/).waitFor()
  await button('开启自动导入').click()
  const importPanel = page.getByRole('dialog',{ name:'设置自动导入' })
  const selectedSources = panel => panel.locator('.source-options input:checked').evaluateAll(nodes => nodes.map(node => node.value).sort())
  assert.deepEqual(await selectedSources(importPanel), [...allSources].sort())
  assert.equal(await importPanel.getByRole('checkbox',{name:'自动记住明确的项目决定'}).isChecked(), true)
  assert.match(await importPanel.innerText(), /直接写入可共享的项目记忆/)
  assert.ok((await importPanel.locator('.auto-remember-field small').innerText()).length <= 52)
  assert.equal(await button('确认开启').isEnabled(), true)
  await button('清空').click()
  assert.equal(await button('确认开启').isDisabled(), true)
  await button('全选').click()
  await importPanel.getByRole('checkbox',{name:'Codex'}).uncheck()
  await poll()
  assert.deepEqual(await selectedSources(importPanel), allSources.filter(id => id !== 'codex').sort())
  await page.keyboard.press('Escape')
  assert.equal(auto.enabled,false)
  await button('折叠导航').click()
  await entry.focus()
  await entry.press('Enter')
  await settings.waitFor()
  await button('展开导航').click()
  await button('模型与订阅').click()
  await button('检查订阅状态').waitFor()
  await button('手动同步').click()
  await button('导出 Bundle JSON').waitFor()
  await page.locator('section[aria-label="WebDAV / NAS 同步"]').getByText(/手动同步/).waitFor()
  await button('自动同步').click()
  await page.locator('footer a[href="#backups"]').waitFor()
  assert.match(await settings.innerText(), /关闭网页后.*服务运行/)
  assert.match(await settings.innerText(), /新消息会整理成待审核记忆/)
  assert.equal(await button('开启自动导入').isEnabled(), true)
  assert.deepEqual(await selectedSources(settings), [...allSources].sort())
  const minutes = page.getByLabel('空闲分钟数')
  assert.equal(await minutes.inputValue(), '15')
  await button('清空').click()
  await poll()
  assert.equal(await settings.locator('.source-options input:checked').count(), 0)
  assert.equal(await button('开启自动导入').isDisabled(), true)
  await button('全选').click()
  assert.deepEqual(await selectedSources(settings), [...allSources].sort())
  await button('清空').click()
  for (const name of ['Cursor', 'Copilot Chat', 'Copilot CLI', 'Cline', 'Roo Code']) assert.equal(await check(name).isChecked(), false)
  for (const name of ['Claude Code', 'OpenCode', 'Gemini CLI', 'Pi']) assert.equal(await check(name).isChecked(), false)
  await check('Antigravity CLI').press('Space')
  await check('Gemini CLI').check()
  await minutes.fill('0')
  assert.equal(await button('开启自动导入').isDisabled(), true)
  await minutes.fill('12')
  const settingsAutoRemember = settings.getByRole('checkbox', { name: '自动记住明确的项目决定' })
  assert.equal(await settingsAutoRemember.isChecked(), true)
  await settingsAutoRemember.uncheck()
  assert.match(await settings.innerText(), /仅生成待审核候选/)
  await poll()
  await verifyLayout(page, 1440, 'light')
  assert.deepEqual(posts, [], '打开页面、选择来源和轮询都不能启动服务')
  await button('开启自动导入').press('Enter')
  await entry.getByText(/自动导入已开启/).waitFor()
  const config = { enabled: true, sources: ['gemini-cli', 'gemini-native'], idleMinutes: 12, autoRemember: false }
  expectPost('continuity', config)
  assert.equal(await settingsAutoRemember.isChecked(), false)
  const decisionA = addAutoDecision('包管理器统一使用 pnpm', 'package.manager')
  await poll()
  await settings.getByText('已自动记住 1 条决定').waitFor()
  await settings.getByText('手动操作与记录').click()
  await button('立即扫描').click()
  await settings.getByText('2 个会话待整理').waitFor()
  await settings.getByText(/预计 .*整理/).waitFor()
  expectPost('continuity', { action: 'scan' })
  await button('立即整理').click()
  await settings.getByText('新增候选 1 条').waitFor()
  expectPost('continuity', { action: 'organize' })
  await page.getByRole('link', { name: '查看待审' }).click()
  const rows = page.locator('.memory-rows')
  await rows.getByText('阶段整理候选').waitFor()
  assert.equal(await rows.locator('.memory-row').count(), 1)
  await button('编辑').click()
  const draft = page.locator('.inspector textarea[name="content"]')
  await draft.fill('尚未保存的编辑')
  addCandidate('轮询新增候选')
  auto.running = true
  await poll()
  await entry.getByText(/正在导入/).waitFor()
  assert.equal(await draft.inputValue(), '尚未保存的编辑')
  assert.equal(await draft.evaluate(el => document.activeElement === el), true)
  auto.running = false
  await draft.press('Escape')
  await rows.getByText('轮询新增候选').waitFor()
  addCandidate('无人编辑时自动更新')
  await poll()
  await rows.getByText('无人编辑时自动更新').waitFor()
  await entry.click()
  await button('暂停自动导入').click()
  await entry.getByText(/自动导入已暂停/).waitFor()
  expectPost('continuity', { ...config, enabled: false })
  assert.deepEqual(await selectedSources(settings), config.sources)
  await button('全选').click()
  await button('取消修改').click()
  assert.deepEqual(await selectedSources(settings), config.sources)
  await settings.getByText('手动操作与记录').click()
  assert.equal(await button('立即扫描').isDisabled(), true)
  console.log('✓ 明确授权、来源 ID、扫描整理、候选刷新、编辑保护和暂停')

  await button('生成邀请').click()
  expectPost('peers', { action: 'invite' })
  const inviteGroup = page.getByRole('group', { name: '一次性邀请' })
  await inviteGroup.waitFor()
  await button('复制邀请').click()
  assert.equal(await page.evaluate(() => window.testClipboard), invitation)
  await button('隐藏邀请').click()
  await inviteGroup.waitFor({ state: 'hidden' })

  await button('输入邀请').click()
  const inviteInput = settings.locator('textarea[placeholder*="粘贴旧设备"]')
  await inviteInput.fill('expired-or-wrong-invite')
  await button('确认加入').click()
  await settings.getByText('邀请已失效，请重新生成').waitFor()
  await inviteInput.fill(invitation)
  await button('确认加入').click()
  expectPost('peers', { action: 'join', invitation })
  await inviteInput.waitFor({ state: 'hidden' })

  devices.pending.push({ ...laptop })
  await poll()
  await entry.getByText(/1 台待批准/).waitFor()
  assert.equal(await entry.getAttribute('data-pending'), 'true')
  const pendingRow = page.getByRole('group', { name: `待批准 ${laptop.name}` })
  await pendingRow.getByRole('button', { name: '批准', exact: true }).click()
  expectPost('peers', { action: 'approve', id: laptop.id })
  await entry.getByText(/1\/1 台在线/).waitFor()

  addPeerMemory('对端同步新记忆')
  devices.peers[0].lastSyncAt = new Date(Date.now() + 5000).toISOString()
  await page.getByRole('link', { name: '查看待审' }).click()
  await poll()
  await rows.getByText('对端同步新记忆').waitFor()

  await entry.click()
  await button('立即同步').click()
  expectPost('peers', { action: 'sync' })
  await settings.getByText('无法连接到测试设备').waitFor()
  assert.equal(await entry.getAttribute('data-error'), 'true')

  const peerRow = page.getByRole('group', { name: `配对设备 ${laptop.name}` })
  await peerRow.getByRole('button', { name: '撤销配对', exact: true }).click()
  await peerRow.getByRole('button', { name: '取消', exact: true }).click()
  await peerRow.getByRole('button', { name: '撤销配对', exact: true }).click()
  await peerRow.getByRole('button', { name: '确认撤销', exact: true }).click()
  expectPost('peers', { action: 'revoke', id: laptop.id })
  await peerRow.waitFor({ state: 'hidden' })
  await button('暂停同步').click()
  expectPost('peers', { action: 'disable' })
  await settings.getByText('未配对',{exact:true}).waitFor()
  console.log('✓ 邀请复制、无效拦截、审批入网、对端自动刷新、错误提示与两步撤销')

  await button('模型与订阅').click()
  await button('检查订阅状态').click()
  expectPost('gateway/status', {})
  const gwSection = page.locator('section[aria-label="本机订阅概况"]')
  await gwSection.getByText(/3 条订阅，1 条读取异常/).waitFor()
  await gwSection.getByText(/ChatGPT \/ Codex · 1/).click()
  await gwSection.getByText(/剩余 68.5%/).waitFor()
  await gwSection.getByText(/42 次请求，1 次错误/).waitFor()
  console.log('✓ 多订阅只读状态与窗口明细展示')

  await button('自动同步').click()
  missing.add('/api/continuity')
  missing.add('/api/peers')
  await poll()
  await settings.getByText(/导入状态不可用/).waitFor()
  await settings.getByText(/设备状态不可用/).waitFor()
  assert.equal(await entry.getAttribute('data-error'), 'true')
  missing.clear()
  await settings.getByRole('button', { name: '重试' }).first().click()
  await poll()
  await entry.getByText(/自动导入已暂停/).waitFor()
  console.log('✓ 接口不可用降级提示与重试恢复')

  for (const width of [1440, 850, 700, 390]) await verifyLayout(page, width, 'light')
  await page.getByRole('button', { name: '切换深色' }).click()
  for (const width of [1440, 850, 700, 390]) await verifyLayout(page, width, 'dark')
  console.log('✓ 1440/850/700/390px 深浅双主题无溢出与裁切')

  await page.goto(origin + '/#overview')
  await button('恢复自动导入').click()
  assert.deepEqual(await selectedSources(importPanel), config.sources)
  assert.equal(await importPanel.getByRole('checkbox',{name:'自动记住明确的项目决定'}).isChecked(), false)
  await importPanel.getByRole('button',{name:'确认恢复'}).click()
  await button('自动导入已开启').waitFor()
  expectPost('continuity',config)
  await button('自动导入已开启').click()
  assert.equal(await minutes.inputValue(),'12')
  await settingsAutoRemember.check()
  await button('保存设置').click()
  expectPost('continuity', { ...config, autoRemember: true })
  await settings.getByText('明确的项目决定会在增量导入后直接写入项目记忆').waitFor()
  await settings.getByText('手动操作与记录').click()
  await settings.getByText('累计自动记住 1 条决定').waitFor()

  // Agent status lifecycle: waiting -> manual preview must not change state -> read 0 -> read N -> outdated update/remove.
  await button('Agent 接入').click()
  const agentPanel = page.locator('.agent-access-settings')
  await agentPanel.getByText('尚未接入 Agent').first().waitFor()
  await agentPanel.getByRole('button', { name: '接入 Codex' }).click()
  await agentPanel.getByRole('button', { name: '确认接入' }).click()
  await agentPanel.getByText('等待首次读取', { exact: true }).first().waitFor()
  assert.equal(await page.getByText('已验证', { exact: true }).count(), 0)
  await agentPanel.getByRole('button', { name: '预览记忆' }).click()
  await agentPanel.getByText('匹配项目 · 决策测试项目').waitFor()
  assert.equal(agents[0].lastReadAt, null)
  await agentPanel.getByText('等待首次读取', { exact: true }).first().waitFor()

  const readAt = new Date().toISOString()
  agents[0].lastReadAt = readAt
  agents[0].lastReadCount = 0
  await poll()
  await agentPanel.getByText('已读取', { exact: true }).first().waitFor()
  await agentPanel.getByText(/已连接，当前无可用记忆/).first().waitFor()

  agents[0].lastReadCount = 3
  await poll()
  await agentPanel.getByText(/3 条/).first().waitFor()

  agents[0].outdated = true
  agents[1].error = '读取权限不足'
  agents[3].installed = true
  agents[3].outdated = true
  await poll()
  await agentPanel.getByText('旧配置需更新', { exact: true }).first().waitFor()
  await agentPanel.getByText('配置异常', { exact: true }).first().waitFor()
  await agentPanel.getByRole('button', { name: '更新 Codex' }).click()
  await agentPanel.getByRole('button', { name: '确认更新' }).click()
  expectPost('agents', { client: 'codex', action: 'enable', confirm: true })
  await agentPanel.getByRole('button', { name: '移除 Alma' }).click()
  await agentPanel.getByRole('button', { name: '确认移除' }).click()
  expectPost('agents', { client: 'alma', action: 'disable', confirm: true })

  // ProjectDeck: live read status, latest decision quick actions, 已生效 wording, and open-conflict exclusion.
  await page.goto(origin + '/#overview')
  const deck = page.getByRole('region', { name: '最近项目' })
  await deck.getByText(/Codex 已读取.*3 条.*1 个异常/).waitFor()
  await deck.getByText('包管理器统一使用 pnpm').waitFor()
  await page.setViewportSize({ width:1440, height:960 })
  await deck.getByText(/已开启自动记忆/).last().waitFor()
  await page.locator('.memory-row button').filter({hasText:'包管理器统一使用 pnpm'}).click()
  await page.locator('.inspector').getByText('自动记住', { exact:true }).waitFor()
  await deck.getByRole('button', { name: '包管理器统一使用 pnpm', exact: true }).click()
  const detail = page.getByRole('dialog', { name: '记忆详情' })
  await detail.getByText('已生效', { exact: true }).waitFor()
  await detail.getByText('自动记住', { exact: true }).waitFor()
  assert.equal(await detail.getByText('已确认', { exact: true }).count(), 0)
  await page.keyboard.press('Escape')
  await deck.getByRole('button', { name: '纠错 包管理器统一使用 pnpm' }).click()
  await detail.getByRole('heading', { name: '编辑记忆' }).waitFor()
  await page.keyboard.press('Escape')
  await deck.getByRole('button', { name: '遗忘 包管理器统一使用 pnpm' }).click()
  await detail.getByRole('heading', { name: '遗忘记忆' }).waitFor()
  await page.keyboard.press('Escape')

  openConflicts.push({ id: 'conflict-1', status: 'open', memory_a_id: decisionA.id, memory_b_id: 'other-id' })
  await poll()
  auto.revision++
  await poll()
  await page.waitForFunction(() => !document.querySelector('.project-deck .deck-decision'))
  openConflicts.length = 0
  auto.revision++
  await poll()
  await deck.getByText('包管理器统一使用 pnpm').waitFor()
  for (const width of [1440, 850, 700, 390]) await verifyLayout(page, width, 'dark')

  // Verify visible GET /api/agents polling interval is within 10-15s without manual visibilitychange.
  await page.waitForRequest(req => req.url().endsWith('/api/agents') && req.method() === 'GET', { timeout: 14500 })
  const t0 = Date.now()
  await page.waitForRequest(req => req.url().endsWith('/api/agents') && req.method() === 'GET', { timeout: 14500 })
  const elapsed = Date.now() - t0
  assert.ok(elapsed >= 10000 && elapsed <= 14500, `poll elapsed=${elapsed}ms`)

  // First-time onboarding handoff from enabling auto-import directly to Agent setup.
  Object.assign(auto, { enabled: false, autoRemember: false, rememberedDecisions: 0, sources: [], lastScanAt: null, lastOrganizedAt: null })
  await page.goto(origin + '/#memories')
  await poll()
  await button('开启自动导入').click()
  assert.equal(await importPanel.getByRole('checkbox', { name: '自动记住明确的项目决定' }).isChecked(), true)
  await importPanel.getByRole('button', { name: '确认开启' }).click()
  await page.getByRole('dialog', { name: '设置自动导入' }).getByText('下一步 · 接入常用 Agent').waitFor()
  assert.equal(posts.at(-1).path, '/api/continuity')
  assert.equal(posts.at(-1).body.enabled, true)
  assert.equal(posts.at(-1).body.autoRemember, true)
  assert.equal(posts.at(-1).body.idleMinutes, 12)
  assert.deepEqual([...posts.at(-1).body.sources].sort(), [...allSources].sort())
  await page.getByRole('dialog', { name: '设置自动导入' }).getByRole('button', { name: /查看 Agent 状态|去接入 Agent/ }).click()
  await page.waitForURL('**/#settings?section=agents')
  await agentPanel.getByText('配置异常', { exact: true }).waitFor()
  await agentPanel.getByText('已读取', { exact: true }).first().waitFor()
  console.log('✓ autoRemember、累计条数、lastReadAt/lastReadCount/outdated 更新与移除、预览不改状态、冲突排除、已生效文案和 12s 轮询')

  // Older server compatibility: missing autoRemember and rememberedDecisions must not break UI or send unknown field.
  delete auto.autoRemember
  delete auto.rememberedDecisions
  Object.assign(auto, { enabled: false, sources: [] })
  await page.goto(origin + '/#memories')
  await poll()
  await button('开启自动导入').click()
  assert.equal(await importPanel.getByRole('checkbox', { name: '自动记住明确的项目决定' }).count(), 0)
  await importPanel.getByRole('button', { name: '确认开启' }).click()
  await page.getByRole('dialog', { name: '设置自动导入' }).getByText('下一步 · 接入常用 Agent').waitFor()
  assert.equal('autoRemember' in posts.at(-1).body, false)
  console.log('✓ 老版接口缺省新字段兼容')

  assert.deepEqual(unexpected, [])
} finally {
  await browser.close()
  db.close()
}
