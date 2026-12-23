// Run with node tests/continuity-browser.mjs. All HTTP is fulfilled in Playwright.
// No listener, application service, client directories, real clipboard or gateway.
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { chromium } from 'playwright-core'
import { build } from 'vite'
import { openDb } from '../server/db.js'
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
  const auto = { enabled: false, sources: [], idleMinutes: 15, lastScanAt: null, lastChangeAt: null,
    lastOrganizedAt: null, pendingSessions: 0, running: false, lastError: null, addedCandidates: 0, revision: 1 }
  const devices = { enabled: false, deviceName: '测试台式机', peers: [], pending: [], lastError: null }
  const posts = [], unexpected = []
  const missing = new Set()
  function addCandidate(title) {
    history.create({ title, content: '仅用于浏览器验收', status: 'candidate' })
    auto.revision++
  }
  function addPeerMemory(title) {
    history.create({ title, content: '来自测试笔记本', status: 'candidate' })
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
    if (path === '/api/state') return json({ ...coverage(db), projects: [], memories: memories(db), conflicts: [], settings: {} })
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
      if (body?.action === 'scan') Object.assign(auto, { lastScanAt: now(), lastChangeAt: now(), pendingSessions: 2 })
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
        case 'approve':
          devices.peers.push({ ...laptop, online: true, lastSyncAt: now(), lastError: null })
          // fall through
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
  return { auto, devices, posts, missing, unexpected, addCandidate, addPeerMemory, respond }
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
  const { auto, devices, posts, missing, unexpected, addCandidate, addPeerMemory, respond } = fixture(db)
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
  await entry.getByText(/采集未开启.*未配对/).waitFor()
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
  await button('设备与采集').click()
  await page.locator('footer a[href="#backups"]').waitFor()
  assert.match(await settings.innerText(), /关闭网页后.*服务仍需运行/)
  assert.match(await settings.innerText(), /只生成待审核/)
  assert.equal(await button('启用自动采集').isDisabled(), true)
  assert.equal(await settings.locator('input:checked').count(), 0)
  const minutes = page.getByLabel('空闲分钟数')
  assert.equal(await minutes.inputValue(), '15')
  const optional = page.getByRole('group', { name: /可选来源/ })
  assert.equal(await optional.getByRole('checkbox').count(), 4)
  assert.equal(await settings.getByRole('checkbox').count(), 15)
  for (const name of ['Cursor', 'Copilot Chat', 'Copilot CLI', 'Cline', 'Roo Code']) assert.equal(await check(name).isChecked(), false)
  for (const name of ['Claude Code', 'OpenCode', 'Gemini CLI', 'Pi']) assert.equal(await check(name).isChecked(), false)
  await check('Antigravity CLI').press('Space')
  await check('Gemini CLI').check()
  await minutes.fill('0')
  assert.equal(await button('启用自动采集').isDisabled(), true)
  await minutes.fill('12')
  await poll()
  await verifyLayout(page, 1440, 'light')
  assert.deepEqual(posts, [], '打开页面、选择来源和轮询都不能启动服务')
  await button('启用自动采集').press('Enter')
  await entry.getByText(/采集已开启/).waitFor()
  const config = { enabled: true, sources: ['gemini-cli', 'gemini-native'], idleMinutes: 12 }
  expectPost('continuity', config)
  await button('立即扫描').click()
  await settings.getByText('2 个会话待整理').waitFor()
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
  await entry.getByText(/采集中/).waitFor()
  assert.equal(await draft.inputValue(), '尚未保存的编辑')
  assert.equal(await draft.evaluate(el => document.activeElement === el), true)
  auto.running = false
  await draft.press('Escape')
  await rows.getByText('轮询新增候选').waitFor()
  addCandidate('无人编辑时自动更新')
  await poll()
  await rows.getByText('无人编辑时自动更新').waitFor()
  await entry.click()
  await button('暂停采集').click()
  await entry.getByText(/采集已暂停/).waitFor()
  expectPost('continuity', { ...config, enabled: false })
  assert.equal(await button('立即扫描').isDisabled(), true)
  console.log('✓ 明确授权、来源 ID、扫描整理、候选刷新、编辑保护和暂停')

  // Pairing flow: invite, clipboard copy, join validation, approval, sync error, revoke confirm, disable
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

  // Peer sync updates refresh workbench automatically
  addPeerMemory('对端同步新记忆')
  devices.peers[0].lastSyncAt = new Date(Date.now() + 5000).toISOString()
  await page.getByRole('link', { name: '查看待审' }).click()
  await poll()
  await rows.getByText('对端同步新记忆').waitFor()

  // Sync error surfacing, two-step revoke, pause sync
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
  await entry.getByText(/未配对/).waitFor()
  console.log('✓ 邀请复制、无效拦截、审批入网、对端自动刷新、错误提示与两步撤销')

  // Multi-subscription read-only gateway status
  await button('模型与订阅').click()
  await button('检查订阅状态').click()
  expectPost('gateway/status', {})
  const gwSection = page.locator('section[aria-label="本机订阅概况"]')
  await gwSection.getByText(/3 条订阅，1 条读取异常/).waitFor()
  await gwSection.getByText(/ChatGPT \/ Codex · 1/).click()
  await gwSection.getByText(/剩余 68.5%/).waitFor()
  await gwSection.getByText(/42 次请求，1 次错误/).waitFor()
  console.log('✓ 多订阅只读状态与窗口明细展示')

  // Unavailable endpoint & retry recovery
  await button('设备与采集').click()
  missing.add('/api/continuity')
  missing.add('/api/peers')
  await poll()
  await settings.getByText(/采集状态不可用/).waitFor()
  await settings.getByText(/设备状态不可用/).waitFor()
  assert.equal(await entry.getAttribute('data-error'), 'true')
  missing.clear()
  await settings.getByRole('button', { name: '重试' }).first().click()
  await poll()
  await entry.getByText(/采集已暂停 · 未配对/).waitFor()
  console.log('✓ 接口不可用降级提示与重试恢复')

  // Responsive & dual-theme layout checks (light + dark across 1440/850/700/390)
  for (const width of [1440, 850, 700, 390]) await verifyLayout(page, width, 'light')
  await page.getByRole('button', { name: '切换深色' }).click()
  for (const width of [1440, 850, 700, 390]) await verifyLayout(page, width, 'dark')
  console.log('✓ 1440/850/700/390px 深浅双主题无溢出与裁切')

  assert.deepEqual(unexpected, [])
} finally {
  await browser.close()
  db.close()
}
