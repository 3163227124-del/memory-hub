import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { DatabaseSync } from 'node:sqlite'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import express from 'express'
import { chromium } from 'playwright-core'
import { openDb, now } from '../server/db.js'
import { createApp } from '../server/app.js'
import { createVersioning } from '../server/versioning.mjs'

const root = fileURLToPath(new URL('../', import.meta.url))
const dist = process.env.UI_DIST ? resolve(process.env.UI_DIST) : join(root, 'dist')
const shotsDir = process.env.UI_SHOTS_DIR || ''

const chromeCandidates = [
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
]
const executablePath = chromeCandidates.find(p => existsSync(p))
assert.ok(executablePath, 'No local Chrome/Edge executable found for playwright-core')

function seedTempDb(db, workDir) {
  const ts = now()
  const insertProj = db.prepare(`INSERT INTO projects(id,name,slug,description,root_paths_json,git_remote,aliases_json,devices_json,status,created_at,updated_at)
    VALUES(?,?,?,?,?,?,?,?, 'active', ?, ?)`)
  insertProj.run(
    'proj-hub', 'memory-hub', 'memory-hub',
    '跨 Codex / Alma / Orca / Gemini 的本地记忆管理中心 MVP',
    JSON.stringify([workDir, 'D:\\other-machine\\missing-repo']),
    'https://github.com/example/memory-hub.git',
    JSON.stringify(['记忆中心', 'mh']),
    JSON.stringify(['WORK-PC', 'MACBOOK']),
    ts, ts,
  )
  insertProj.run(
    'proj-shop', 'storefront-ui', 'storefront-ui',
    '商品页视觉与导出尺寸规范验证',
    JSON.stringify([workDir]),
    null,
    JSON.stringify(['商城']),
    JSON.stringify(['WORK-PC']),
    ts, ts,
  )
  for (let i = 1; i <= 10; i++) {
    const idx = String(i).padStart(2, '0')
    insertProj.run(
      `proj-long-${idx}`,
      `跨客户端长期记忆聚合与版本回溯工作台二期验收项目_超长中文名称测试${idx}`,
      `long-cn-project-${idx}`,
      '长中文项目名截断与计数对齐回归用例',
      JSON.stringify([workDir]),
      null,
      '[]',
      JSON.stringify(['WORK-PC']),
      ts, ts,
    )
  }

  const insertRun = db.prepare(`INSERT INTO source_sync_runs(source,status,scanned,added,updated,message_count,warnings_json,redactions,duration_ms,started_at,synced_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?)`)
  const runs = [
    ['alma', 'healthy', 52, 52, 0, 502, JSON.stringify(['Alma memories 表为空，已启用 chat_threads / chat_messages 只读采集']), 310, 680],
    ['alma-md', 'healthy', 2, 2, 0, 2, '[]', 0, 5],
    ['codex', 'healthy', 50, 50, 0, 1234, '[]', 824, 5200],
    ['orca', 'healthy', 18, 18, 0, 487, '[]', 88, 290],
    ['gemini-antigravity', 'healthy', 3, 3, 0, 5, '[]', 0, 8],
    ['gemini-cli', 'healthy', 1, 1, 0, 1, '[]', 0, 4],
  ]
  for (const r of runs) insertRun.run(...r, ts, ts)

  const insertSession = db.prepare(`INSERT INTO sessions(id,source,external_id,project_id,title,cwd,device_name,model,message_count,started_at,updated_at,content_hash,raw_path,pinned,redactions)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,0,?)`)
  const insertMsg = db.prepare(`INSERT INTO messages(id,session_id,seq,role,content,timestamp,tool_summary,token_estimate)
    VALUES(?,?,?,?,?,?,?,?)`)

  const sessionDefs = [
    ['codex:s1', 'codex', 's1', 'proj-hub', '统一导出预览图尺寸讨论', workDir, 'WORK-PC', 'gpt-test', 1234, 2],
    ['alma:s2', 'alma', 's2', 'proj-hub', 'Alma 记忆表为空排查', workDir, 'WORK-PC', 'local', 2, 1],
    ['orca:s3', 'orca', 's3', 'proj-hub', 'Orca 并行前端联调', workDir, 'MACBOOK', 'local', 2, 0],
    ['gemini-cli:s4', 'gemini-cli', 's4', 'proj-hub', 'Gemini CLI 接入核对', workDir, 'WORK-PC', 'gemini', 1, 0],
    ['gemini-antigravity:s5', 'gemini-antigravity', 's5', 'proj-hub', 'Antigravity 会话摘要验证', workDir, 'WORK-PC', 'gemini', 1, 0],
    ['alma-md:s6', 'alma-md', 's6', 'inbox', 'MEMORY.md 偏好导入', null, 'WORK-PC', null, 1, 0],
    ['codex:s7', 'codex', 's7', 'proj-shop', '商品详情页导出尺寸确认', workDir, 'WORK-PC', 'gpt-test', 1, 0],
  ]
  for (const [id, source, ext, pid, title, cwd, dev, model, count, red] of sessionDefs) {
    insertSession.run(id, source, ext, pid, title, cwd, dev, model, count, ts, ts, 'h-' + ext, null, red)
  }

  insertMsg.run('codex:s1:m1', 'codex:s1', 1, 'user', '商品预览图默认宽度先定为 1200px，后续看清晰度再调整。', ts, null, 28)
  insertMsg.run('codex:s1:m2', 'codex:s1', 2, 'assistant', '决定：预览图输出宽度 1200px，验证通过：采用 Transparent 透明背景导出 PNG。', ts, 'apply_patch', 32)
  insertMsg.run('alma:s2:m1', 'alma:s2', 1, 'user', '检查 Alma memories 表为何为空', ts, null, 20)
  insertMsg.run('alma:s2:m2', 'alma:s2', 2, 'assistant', '踩坑：memories 表为 0 行，已改为只读采集 chat_threads 与 chat_messages。', ts, null, 34)
  insertMsg.run('orca:s3:m1', 'orca:s3', 1, 'user', '确认深浅色主题与 390px 窄屏无横向溢出', ts, null, 24)
  insertMsg.run('orca:s3:m2', 'orca:s3', 2, 'assistant', '待办：验证 Ctrl+K 全局搜索与 WebDAV 拉取预览合入流程。', ts, null, 28)
  insertMsg.run('gemini-cli:s4:m1', 'gemini-cli:s4', 1, 'assistant', 'stdio MCP 工具返回合法 JSON-RPC 2.0 响应。', ts, null, 20)
  insertMsg.run('gemini-antigravity:s5:m1', 'gemini-antigravity:s5', 1, 'assistant', '已完成会话摘要只读验证。', ts, null, 18)
  insertMsg.run('alma-md:s6:m1', 'alma-md:s6', 1, 'user', '我偏好默认使用中文回复，界面保持简洁克制。', ts, null, 20)
  insertMsg.run('codex:s7:m1', 'codex:s7', 1, 'assistant', '商品详情页导出组件待联调。', ts, null, 16)

  const v = createVersioning(db)
  v.create({
    project_id: 'proj-hub', topic_key: 'image.output_resolution', title: '预览图输出宽度',
    content: '商品预览图默认输出宽度 1200px，背景 Transparent 透明，保留 alpha 通道。', category: 'project', status: 'active',
    source_session_id: 'codex:s1', source_message_id: 'codex:s1:m2', reason: '初始化基线',
  })
  v.create({
    project_id: 'proj-hub', topic_key: 'workflow.sync', title: '只读采集流程已验证',
    content: `验证通过：先打开只读 SQLite 快照，再经过正则脱敏写入自有索引库。见 \`${join(workDir,'guide.txt')}\` 和 \`${join(workDir,'remote-source.psd')}\`。`, category: 'workflow', status: 'active',
    source_session_id: 'alma:s2', source_message_id: 'alma:s2:m2', reason: '同步流程沉淀',
  })
  v.create({
    project_id: 'proj-hub', topic_key: 'failure.alma_memories', title: 'Alma memories 表为空',
    content: '失败经验：不可依赖 Alma memories 表，也不要全表扫描 vec0 虚拟表 memory_embeddings。', category: 'failure', status: 'active',
    source_session_id: 'alma:s2', source_message_id: 'alma:s2:m2', reason: '避免误采',
  })
  v.create({
    project_id: 'proj-hub', topic_key: 'task.release_check', title: '完成窄屏与深色主题验收',
    content: '待办：在 1440px 与 390px 下逐页核对深浅色主题、抽屉与 Ctrl+K。', category: 'task', status: 'active',
    source_session_id: 'orca:s3', source_message_id: 'orca:s3:m2', reason: '验收清单',
  })
  v.create({
    project_id: 'proj-hub', topic_key: 'candidate.style', title: '候选记忆：界面配色建议',
    content: '采用灰蓝底白卡搭配 Indigo 图表强调色，支持深浅色切换。', category: 'project', status: 'candidate',
    source_session_id: 'orca:s3', source_message_id: 'orca:s3:m1', reason: '候选待审',
  })
  v.create({
    project_id: null, scope: 'global', topic_key: 'me.language', title: '默认中文交流偏好',
    content: '默认使用中文沟通，界面文案简洁直接。', category: 'personal', status: 'active',
    source_session_id: 'alma-md:s6', source_message_id: 'alma-md:s6:m1', reason: '个人偏好',
  })

  db.exec('CREATE TABLE IF NOT EXISTS mcp_calls (id INTEGER PRIMARY KEY,tool TEXT NOT NULL,ok INTEGER NOT NULL,created_at TEXT NOT NULL)')
  const logStmt = db.prepare('INSERT INTO mcp_calls(tool,ok,created_at) VALUES(?,?,?)')
  logStmt.run('coverage_report', 1, ts)
  logStmt.run('memory_search', 1, ts)
  logStmt.run('project_resume_pack', 1, ts)

  const mem1 = db.prepare('SELECT id FROM memories WHERE topic_key=?').get('image.output_resolution')
  return { mem1Id: mem1.id }
}

function startMockDav() {
  const store = new Map()
  const server = createServer(async (req, res) => {
    const auth = req.headers.authorization
    if (auth !== 'Basic ' + Buffer.from('tester:pass-123').toString('base64')) {
      res.writeHead(401); res.end(); return
    }
    const key = req.url || '/'
    if (req.method === 'OPTIONS') {
      res.writeHead(200, { DAV: '1,2', Allow: 'OPTIONS,GET,PUT' }); res.end(); return
    }
    if (req.method === 'PUT') {
      if (req.headers['if-none-match'] === '*' && store.has(key)) {
        res.writeHead(412); res.end(); return
      }
      const chunks = []
      for await (const c of req) chunks.push(c)
      store.set(key, Buffer.concat(chunks))
      res.writeHead(201); res.end(); return
    }
    if (req.method === 'GET') {
      if (!store.has(key)) { res.writeHead(404); res.end(); return }
      const body = store.get(key)
      res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': body.length })
      res.end(body)
      return
    }
    res.writeHead(405); res.end()
  })
  return new Promise(resolveReady => {
    server.listen(0, '127.0.0.1', () => {
      resolveReady({
        url: `http://127.0.0.1:${server.address().port}/dav/`,
        close: () => new Promise(done => server.close(done)),
      })
    })
  })
}

async function main() {
  const dir = mkdtempSync(join(root, '.test-ui-'))
  const dbPath = join(dir, 'temp.db')
  const db = openDb(dbPath)
  writeFileSync(join(dir,'guide.txt'),'Local handoff fixture','utf8')
  assert.equal(existsSync(join(dir,'remote-source.psd')), false)
  const { mem1Id } = seedTempDb(db, dir)
  const dav = await startMockDav()

  const app = createApp({ db })
  const server = createServer(app)
  let vite = null
  if (process.env.UI_DEV === '1') {
    const { createServer: createVite } = await import('vite')
    vite = await createVite({
      configFile: join(root, 'vite.config.mjs'),
      server: { host: '127.0.0.1', middlewareMode: true, hmr: { server }, cors: false },
    })
    app.use(vite.middlewares)
  } else {
    app.use(express.static(dist, { index: 'index.html' }))
    app.get('/{*path}', (_req, res) => res.sendFile(join(dist, 'index.html')))
  }
  await new Promise(done => server.listen(0, '127.0.0.1', done))
  const baseUrl = `http://127.0.0.1:${server.address().port}`

  if (shotsDir) mkdirSync(shotsDir, { recursive: true })
  const browser = await chromium.launch({ executablePath, headless: true })
  const errors = []
  const warnings = []

  try {
    const context = await browser.newContext({
      viewport: { width: 1440, height: 950 },
      acceptDownloads: true,
      locale: 'zh-CN',
    })
    await context.addInitScript(() => {
      let copied = ''
      Object.defineProperty(navigator, 'clipboard', { value: {
        writeText: async text => { copied = text }, readText: async () => copied,
      } })
    })
    await context.route('**/*', route => route.request().url().startsWith(baseUrl + '/') ? route.continue() : route.abort())
    const page = await context.newPage()
    page.setDefaultTimeout(10000)
    page.on('console', msg => {
      if (msg.type() === 'error') errors.push(`console.error: ${msg.text()}`)
      if (msg.type() === 'warning') {
        const text = msg.text()
        if (/react|key prop|controlled|uncontrolled|hydration|invalid dom|deprecated|aria|warning/i.test(text)) {
          warnings.push(`console.warn: ${text}`)
        }
      }
    })
    page.on('pageerror', err => errors.push(`pageerror: ${err.message}`))
    page.on('response', res => {
      const url = res.url()
      if (res.status() >= 400 && !url.includes('favicon')) {
        errors.push(`http ${res.status()}: ${url}`)
      }
    })

    const pages = ['overview', 'projects', 'memories', 'conflicts', 'coverage', 'handoff', 'backups', 'settings']
    async function checkLayout(label) {
      await page.waitForLoadState('networkidle')
      await page.waitForTimeout(180)
      const metrics = await page.evaluate(() => ({
        scrollW: document.documentElement.scrollWidth,
        innerW: window.innerWidth,
        textLen: (document.body.innerText || '').trim().length,
      }))
      assert.ok(metrics.textLen > 10, `${label} appears empty`)
      assert.ok(metrics.scrollW <= metrics.innerW + 1, `${label} horizontal overflow: ${metrics.scrollW} > ${metrics.innerW}`)
    }

    async function checkDataRows(label, expected) {
      const sample = await page.locator('main').evaluate((el, labels) => {
        const visible = []
        const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT)
        for(let t = walker.nextNode(); t; t = walker.nextNode()) {
          const value = t.textContent.trim(), parent = t.parentElement
          if (!value || parent.closest('select,script,style,svg,.sr-only')) continue
          const range = document.createRange()
          range.selectNodeContents(t)
          const r = range.getBoundingClientRect()
          if (r.width > 0 && r.height > 0 && r.left >= 0 && r.right <= innerWidth + 1) {
            visible.push({value, size:parseFloat(getComputedStyle(parent).fontSize)})
          }
        }
        const found = labels.map(label => visible.find(row=>row.value.includes(label)))
        return {missing:labels.filter((_,i)=>!found[i]), sizes:found.filter(Boolean).map(v=>v.size)}
      }, expected)
      assert.deepEqual(sample.missing, [], label+' missing visible labels: '+sample.missing.join(', '))
      assert.ok(Math.min(...sample.sizes)>=11, label+' data row font too small')
      return Math.min(...sample.sizes)
    }

    async function checkContrast(label) {
      const results = await page.evaluate(() => {
        function parseRgb(str) {
          const m = str.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?\)/)
          return m ? [Number(m[1]), Number(m[2]), Number(m[3]), m[4] === undefined ? 1 : Number(m[4])] : null
        }
        function lum([r, g, b]) {
          const [rs, gs, bs] = [r, g, b].map(c => {
            const v = c / 255
            return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4)
          })
          return 0.2126 * rs + 0.7152 * gs + 0.0722 * bs
        }
        function effectiveBg(el) {
          let cur = el
          while (cur) {
            const bg = parseRgb(getComputedStyle(cur).backgroundColor)
            if (bg && bg[3] > 0.95) return bg
            cur = cur.parentElement
          }
          return parseRgb(getComputedStyle(document.body).backgroundColor) || [255, 255, 255, 1]
        }
        function ratio(fg, bg) {
          const l1 = lum(fg), l2 = lum(bg)
          return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05)
        }
        const samples = [
          ...document.querySelectorAll('.nav-group, .muted, .badge, .btn.primary, .sidebar nav a[aria-current="page"]'),
        ].filter(el => {
          const r = el.getBoundingClientRect()
          return r.width > 0 && r.height > 0 && (el.textContent || '').trim().length > 0
        })
        const checks = samples.map(el => {
          const fg = parseRgb(getComputedStyle(el).color)
          const bg = effectiveBg(el)
          return {
            cls: el.className?.toString().slice(0, 32) || el.tagName,
            text: (el.textContent || '').trim().slice(0, 18),
            ratio: Number(ratio(fg, bg).toFixed(2)),
          }
        })
        const min = checks.reduce((a, b) => (b.ratio < a.ratio ? b : a), { ratio: 99 })
        const bad = checks.filter(c => c.ratio < 4.5)
        return { count: checks.length, min, bad }
      })
      assert.equal(results.bad.length, 0, `${label} low contrast elements: ${JSON.stringify(results.bad)}`)
      return results.min
    }

    await page.goto(baseUrl + '/#overview')
    await page.evaluate(() => { localStorage.setItem('mh-theme', 'light'); document.documentElement.dataset.theme = 'light' })
    await page.reload()
    const desktopIcons = await page.evaluate(() => ({
      mobileOnlyVisible: [...document.querySelectorAll('.mobile-only')].filter(el => getComputedStyle(el).display !== 'none').length,
      scrollPadTop: parseFloat(getComputedStyle(document.documentElement).scrollPaddingTop || '0'),
    }))
    assert.equal(desktopIcons.mobileOnlyVisible, 0, 'Desktop should hide all .mobile-only icons')
    const header = await page.locator('.topbar').boundingBox()
    assert.ok(header && desktopIcons.scrollPadTop >= header.height-1, 'Sticky header must not hide anchored content')

    const minContrast = {}
    for (const p of pages) {
      await page.goto(`${baseUrl}/#${p}`)
      await checkLayout(`1440x950-light-${p}`)
      const crumb = await page.locator('.crumb').innerText()
      const expectedGroup = ['coverage', 'backups', 'settings'].includes(p) ? '资料管理' : '工作区'
      assert.ok(crumb.startsWith(expectedGroup), `${p} breadcrumb "${crumb}" should start with "${expectedGroup}"`)
      if (p === 'coverage') {
        assert.equal(await page.locator('main').getByRole('button', { name: /重新同步|一键同步/ }).count(), 0, 'Coverage must not duplicate topbar sync CTA')
      }
      if (p === 'projects') {
        const rows = await page.evaluate(() => {
          return [...document.querySelectorAll('.project-item')].map(item => {
            const ir = item.getBoundingClientRect()
            const title = item.querySelector('strong')
            const count = item.querySelector('strong + span')
            const tr = title.getBoundingClientRect()
            const cr = count.getBoundingClientRect()
            return {
              text: title.textContent,
              hasTitleAttr: title.hasAttribute('title'),
              whiteSpace: getComputedStyle(title).whiteSpace,
              overflow: getComputedStyle(title).textOverflow,
              sameLine: Math.abs((tr.top + tr.height / 2) - (cr.top + cr.height / 2)) <= 6,
              countInside: cr.right <= ir.right + 1,
            }
          })
        })
        assert.ok(rows.length >= 12, 'Expected long Chinese projects loaded')
        const tails=await page.locator('.project-item .project-name > span + span').evaluateAll(els=>els.map(e=>{
          const r=e.getBoundingClientRect(), line=e.closest('strong').getBoundingClientRect()
          return r.width>0 && r.right<=line.right+1 && r.left>=line.left ? e.innerText : null
        }))
        assert.ok(new Set(tails.filter(Boolean)).size>=12,'Same-prefix projects must retain their identifying suffix')
        for (const r of rows) {
          assert.ok(r.hasTitleAttr && r.whiteSpace === 'nowrap' && r.overflow === 'ellipsis', `Long title attrs invalid: ${JSON.stringify(r)}`)
          assert.ok(r.sameLine && r.countInside, `Project count wrapped or clipped: ${JSON.stringify(r)}`)
        }
        assert.equal(await page.locator('main').getByRole('button', { name: /生成接续包|接续项目/ }).count(), 0, 'Projects header should not duplicate handoff tab')
        const desktopTabs = await page.locator('.tabs[aria-label="项目视图"] [role="tab"]').allInnerTexts()
        assert.equal(desktopTabs.length, 5, `Expected 5 project detail tabs per SPEC 4, got: ${JSON.stringify(desktopTabs)}`)
        for (const label of ['记忆', '历史会话', '工作流与踩坑', '一键接续', '关联路径与设备']) {
          assert.ok(desktopTabs.some(t => t.includes(label)), `Missing project tab "${label}" in ${JSON.stringify(desktopTabs)}`)
        }
      }
      if (p === 'overview' || p === 'coverage') {
        const c = await checkContrast(`1440-light-${p}`)
        minContrast[`light-${p}`] = c.ratio
      }
      if (shotsDir) {
        await page.screenshot({ path: join(shotsDir, `1440-light-${p}.png`), fullPage: false })
      }
    }
    await page.goto(`${baseUrl}/#coverage`)
    await checkLayout('1440-coverage-detail')
    minContrast['source-minFs'] = await checkDataRows('1440-coverage',['Alma','Codex','Orca','Gemini','1,235'])

    await page.goto(`${baseUrl}/#overview`)
    await page.getByRole('button', { name: '折叠导航' }).click()
    await page.waitForTimeout(220)
    assert.ok(await page.locator('.shell.compact').count() === 1, 'Sidebar should collapse')
    await checkLayout('1440x950-light-compact')
    await page.getByRole('button', { name: '展开导航' }).click()
    await page.waitForTimeout(220)

    await page.getByRole('button', { name: '切换深色' }).click()
    await page.waitForTimeout(180)
    for (const p of pages) {
      await page.goto(`${baseUrl}/#${p}`)
      await checkLayout(`1440x950-dark-${p}`)
      if (p === 'overview' || p === 'coverage' || p === 'handoff' || p === 'settings') {
        const c = await checkContrast(`1440-dark-${p}`)
        minContrast[`dark-${p}`] = c.ratio
      }
      if (shotsDir) {
        await page.screenshot({ path: join(shotsDir, `1440-dark-${p}.png`), fullPage: false })
      }
    }
    console.log('✓ 1440x950 light/dark all 8 pages, long CN project rows, breadcrumbs, button hierarchy, contrast:', JSON.stringify(minContrast))

    await page.setViewportSize({ width: 390, height: 844 })
    await page.getByRole('button', { name: '切换浅色' }).click()
    await page.waitForTimeout(150)
    const mobileChartStats = {}
    for (const p of pages) {
      await page.goto(`${baseUrl}/#${p}`)
      await checkLayout(`390-light-${p}`)
      if (p === 'overview') {
        const overlapping = await page.locator('.memory-row').evaluateAll(rows=>rows.filter(row=> {
          const text=row.querySelector('.row-text small').getBoundingClientRect()
          const badge=row.querySelector('.badge').getBoundingClientRect()
          return text.right>badge.left && text.top<badge.bottom && text.bottom>badge.top
        }).length)
        assert.equal(overlapping,0,'移动端摘要不能与状态重叠')
        const more = page.getByRole('button',{name:'更多筛选'})
        await more.click()
        await page.getByLabel('分类',{exact:true}).selectOption('task')
        await page.getByRole('button',{name:'清空条件'}).click()
        await page.getByRole('button',{name:'收起筛选'}).click()
        mobileChartStats.listMinFs = await checkDataRows('390-light-overview',['预览图输出宽度','只读采集流程已验证'])
      }
      if (p === 'coverage') {
        mobileChartStats.sourceMinFs = await checkDataRows('390-light-coverage',['Alma','Codex','Orca','Gemini','1,235'])
      }
      if (p === 'projects') {
        const tabsCheck = await page.evaluate(() => {
          const bar = document.querySelector('.tabs[aria-label="项目视图"]')
          const br = bar.getBoundingClientRect()
          const btns = [...bar.querySelectorAll('button')].map(b => {
            const r = b.getBoundingClientRect()
            return { text: (b.textContent || '').trim(), right: r.right, insideViewport: r.right <= window.innerWidth + 1 }
          })
          return { scrollW: bar.scrollWidth, clientW: bar.clientWidth, right: br.right, btns }
        })
        assert.ok(tabsCheck.scrollW <= tabsCheck.clientW + 1, `390 projects tabs overflow: ${JSON.stringify(tabsCheck)}`)
        assert.ok(tabsCheck.btns.every(b => b.insideViewport), `390 project tab clipped: ${JSON.stringify(tabsCheck)}`)
        assert.equal(tabsCheck.btns.length, 5, `Expected 5 project tabs on 390px, got ${JSON.stringify(tabsCheck.btns)}`)
        const listH = await page.locator('.project-list').evaluate(el => el.getBoundingClientRect().height)
        assert.ok(listH <= 224, `390 project list should be capped near 220px, got ${listH}`)
        const itemHeights = await page.locator('.project-list .project-item').evaluateAll(els =>
          els.slice(0, 6).map(el => ({ h: Math.round(el.getBoundingClientRect().height), sh: el.scrollHeight, ch: el.clientHeight }))
        )
        assert.ok(itemHeights.every(x => x.h >= 50 && x.sh <= x.ch + 2), `390 project items squished: ${JSON.stringify(itemHeights)}`)
        await page.locator('.project-item').nth(1).click()
        await page.waitForTimeout(350)
        const scrollInfo = await page.evaluate(() => {
          const detail = document.querySelector('.projects-layout > section')
          return { y: window.scrollY, detailTop: detail ? detail.getBoundingClientRect().top : 9999 }
        })
        assert.ok(scrollInfo.detailTop < 500, `390 project click should reveal detail card, got ${JSON.stringify(scrollInfo)}`)
        const headingBox = await page.locator('main h1').first().boundingBox()
        const toolbarBox = await page.locator('.topbar').boundingBox()
        assert.ok(headingBox.y >= toolbarBox.y + toolbarBox.height - 1, 'The sticky toolbar clipped the project heading')
      }
      if (p === 'handoff') {
        const selectBox = await page.locator('select[aria-label="选择项目"]').evaluate(el => {
          const r = el.getBoundingClientRect()
          return { right: r.right, width: r.width, view: window.innerWidth }
        })
        assert.ok(selectBox.right <= selectBox.view + 1, `390 handoff select overflows: ${JSON.stringify(selectBox)}`)
      }
      if (p === 'memories') {
        assert.equal(await page.locator('.heading').getByRole('button', { name: '新建记忆' }).count(), 1, 'Memories Heading should contain 新建记忆')
      }
      if (p === 'conflicts') {
        assert.equal(await page.locator('.heading p').count(), 1, 'Conflicts should use unified Heading with description')
      }
      if (shotsDir) {
        await page.screenshot({ path: join(shotsDir, `390-light-${p}.png`), fullPage: false })
      }
    }
    await page.getByRole('button', { name: '展开菜单' }).click()
    await page.waitForTimeout(200)
    await page.locator('.sidebar a[href="#memories"]').click()
    await page.waitForTimeout(180)
    await checkLayout('390-light-menu-nav')

    await page.getByRole('button', { name: '切换深色' }).click()
    await page.waitForTimeout(150)
    for (const p of pages) {
      await page.goto(`${baseUrl}/#${p}`)
      await checkLayout(`390-dark-${p}`)
      if (shotsDir) await page.screenshot({path:join(shotsDir, `390-dark-${p}.png`)})
    }
    console.log('✓ 390x844 light/dark all 8 pages, tabs reachable, mobile menu, list and data row font sizes:', JSON.stringify(mobileChartStats))

    await page.setViewportSize({ width: 1440, height: 950 })
    await page.getByRole('button', { name: '切换浅色' }).click()
    await page.goto(`${baseUrl}/#overview`)
    await checkLayout('flow-start')

    await page.goto(`${baseUrl}/#memories`)
    const filter = name => page.locator('main').getByRole('combobox',{name,exact:true})
    const list = page.locator('.memory-rows .memory-row')
    await filter('来源').selectOption('gemini-cli')
    assert.equal(await list.count(),0)
    await page.getByRole('button',{name:/查看此来源的会话/}).click()
    await page.waitForURL(/#projects\?source=gemini-cli/)
    await page.getByText('Gemini CLI 接入核对',{exact:true}).first().waitFor()
    assert.ok(!(await page.locator('main').innerText()).includes('Orca 并行前端联调'))
    await page.goBack()
    await filter('来源').selectOption('alma')
    await filter('项目').selectOption('proj-hub')
    await filter('分类').selectOption('workflow')
    await filter('状态').selectOption('active')
    await page.getByLabel('搜索记忆',{exact:true}).fill('只读')
    assert.equal(await list.count(),1)
    await list.locator('button').first().click()
    const inspector = page.getByRole('region',{name:'记忆详情',exact:true})
    await inspector.getByRole('button',{name:'原文',exact:true}).click()
    await inspector.getByRole('button',{name:'定位原始消息'}).click()
    await page.locator('dialog .msg-card.highlighted').getByText(/避免误采|只读采集 chat_threads/).first().waitFor()
    await page.keyboard.press('Escape')
    await inspector.getByRole('button',{name:'复制目录'}).first().click()
    assert.equal(await page.evaluate(()=>navigator.clipboard.readText()),dir)
    await page.getByRole('button',{name:'清空条件'}).click()
    await filter('来源').selectOption('alma')
    assert.equal(await list.count(),2)
    await page.getByLabel('全选当前结果').check()
    await filter('批量分类').selectOption('task')
    await page.getByRole('button',{name:'批量改分类',exact:true}).click()
    const selected = db.prepare("SELECT rev_count,category,source_message_id FROM memories WHERE source_session_id='alma:s2' ORDER BY id")
    const before = selected.all()
    assert.equal(before.length,2)
    assert.ok(before.every(m=>m.category!=='task' && m.rev_count===1))
    await page.locator('dialog[open]').getByRole('button',{name:'确认修改'}).click()
    await page.getByText(/已更新 2 条记忆的分类/).waitFor()
    assert.deepEqual(selected.all().map(v=>({...v})),before.map(v=>({...v,category:'task',rev_count:2})))
    await inspector.getByRole('button',{name:'版本',exact:true}).click()
    await inspector.getByText('版本历史 · 2').waitFor()
    console.log('✓ 来源会话、五个条件交集、原文定位、复制路径、多选分类、历史与来源保留')

    await page.goto(`${baseUrl}/#backups`)
    const backupPage = page.locator('main')
    const readPlan = () => page.evaluate(async () => (await fetch('/api/backups')).json())
    const initial = await readPlan()
    assert.equal(initial.enabled, false)
    assert.equal(initial.history.length, 0)
    assert.ok(initial.directory && join(initial.directory, '..').startsWith(dir), 'Backups must use isolated database storage')
    const planSwitch = backupPage.getByRole('switch',{name:'启用自动备份'})
    await planSwitch.check()
    await backupPage.getByLabel('执行频率').selectOption('6')
    await backupPage.getByLabel('保留份数').fill('4')
    await backupPage.getByRole('button',{name:'保存计划'}).click()
    assert.equal((await readPlan()).enabled, false, 'No plan changes before confirmation')
    const modal = page.locator('dialog[open]')
    await modal.getByRole('button',{name:'确认保存'}).click()
    await backupPage.getByText('自动备份已开启',{exact:true}).first().waitFor()
    const configured = await readPlan()
    assert.ok(configured.enabled && configured.keep===4 && configured.intervalHours===6 && configured.nextAt)
    await page.reload()
    await planSwitch.waitFor()
    assert.equal(await planSwitch.isChecked(),true)
    await backupPage.getByRole('button',{name:'立即备份',exact:true}).click()
    const item = backupPage.locator('.bk-history article').first()
    await item.getByText('校验通过',{exact:true}).waitFor()
    const snap = (await readPlan()).history[0]
    assert.equal(snap.kind, 'manual')
    assert.ok(snap.bytes > 0 && snap.sha256?.length === 64)
    await item.getByRole('button',{name:'校验',exact:true}).click()
    await backupPage.locator('.bk-notice').filter({hasText:'校验通过'}).waitFor()
    const originalCount = db.prepare('SELECT COUNT(*) n FROM memories').get().n
    const entry = createVersioning(db).create({title:'快照之后新增', content:'隔离恢复时不能覆盖此条记忆'})
    await item.getByRole('button',{name:'恢复副本'}).click()
    await modal.getByRole('button',{name:'取消'}).click()
    assert.equal(await backupPage.getByText(/已恢复独立副本/).count(),0)
    await item.getByRole('button',{name:'恢复副本'}).click()
    await modal.getByRole('button',{name:'确认校验并恢复'}).click()
    const restoredSection = backupPage.locator('section').filter({hasText:'已恢复独立副本'}).first()
    const recovered = join(await restoredSection.locator('code').first().innerText(),'memory-hub.db')
    assert.ok(recovered.startsWith(dir) && recovered!==dbPath && existsSync(recovered))
    const copy = new DatabaseSync(recovered,{readOnly:true})
    try {
      assert.equal(copy.prepare('SELECT COUNT(*) n FROM memories').get().n,originalCount)
      assert.equal(copy.prepare('SELECT COUNT(*) n FROM memories WHERE id=?').get(entry.id).n,0)
      assert.equal(copy.prepare('PRAGMA quick_check').get().quick_check,'ok')
    } finally {copy.close()}
    assert.equal(db.prepare('SELECT COUNT(*) n FROM memories WHERE id=?').get(entry.id).n,1)
    await planSwitch.uncheck()
    await backupPage.getByRole('button',{name:'保存计划'}).click()
    await modal.getByRole('button',{name:'确认保存'}).click()
    await backupPage.getByText('自动备份未开启',{exact:true}).first().waitFor()
    assert.equal((await readPlan()).enabled,false)
    assert.equal((await readPlan()).nextAt,null)
    console.log('✓ 计划保存与关闭、实际快照、校验、恢复确认、隔离副本与活动库内容核对')
    await page.goto(`${baseUrl}/#overview`)
    await checkLayout('memory-flow-start')
    const hitsBefore = await page.evaluate(async id => (await (await fetch('/api/memories/' + id)).json()).hit_count, mem1Id)
    await page.keyboard.press('Control+k')
    const searchInput = page.locator('dialog.palette input[type="search"]')
    await searchInput.waitFor({ state: 'visible' })
    await searchInput.fill('透')
    await page.waitForSelector('dialog.palette .palette-item')
    await page.waitForTimeout(280)
    const hitsAfterCn1 = await page.evaluate(async id => (await (await fetch('/api/memories/' + id)).json()).hit_count, mem1Id)
    assert.ok(hitsAfterCn1 > hitsBefore, `1-char Chinese search should increment hit_count (${hitsBefore} -> ${hitsAfterCn1})`)
    const cn1Marks = await page.locator('dialog.palette mark').allInnerTexts()
    assert.ok(cn1Marks.some(m => m === '透'), `Expected <mark>透</mark>, got ${JSON.stringify(cn1Marks)}`)

    await searchInput.fill('透明')
    await page.waitForTimeout(350)
    const hitsAfterCn2 = await page.evaluate(async id => (await (await fetch('/api/memories/' + id)).json()).hit_count, mem1Id)
    assert.ok(hitsAfterCn2 > hitsAfterCn1, `2-char Chinese search should increment hit_count (${hitsAfterCn1} -> ${hitsAfterCn2})`)
    const cn2Marks = await page.locator('dialog.palette mark').allInnerTexts()
    assert.ok(cn2Marks.some(m => m === '透明'), `Expected <mark>透明</mark>, got ${JSON.stringify(cn2Marks)}`)

    await page.keyboard.press('ArrowDown')
    await page.keyboard.press('ArrowUp')
    await searchInput.fill('transparent')
    await page.waitForTimeout(350)
    const hitsAfterEn = await page.evaluate(async id => (await (await fetch('/api/memories/' + id)).json()).hit_count, mem1Id)
    assert.ok(hitsAfterEn > hitsAfterCn2, `English word search should increment hit_count (${hitsAfterCn2} -> ${hitsAfterEn})`)
    const enMarks = await page.locator('dialog.palette mark').allInnerTexts()
    assert.ok(enMarks.some(m => m.toLowerCase() === 'transparent'), `Expected <mark>Transparent</mark>, got ${JSON.stringify(enMarks)}`)

    const memHit = page.locator('dialog.palette .palette-item').filter({ hasText: '预览图输出宽度' }).filter({ hasText: '记忆' }).first()
    await memHit.waitFor({ state: 'visible' })
    if (shotsDir) await page.screenshot({ path: join(shotsDir, '1440-light-palette.png') })
    await memHit.click()
    await page.locator('dialog.drawer').waitFor({ state: 'visible' })
    await page.locator('dialog.drawer').getByText(`命中 ${hitsAfterEn} 次`).waitFor({ state: 'visible' })
    console.log(`✓ Ctrl+K search (1-char CN 透, 2-char CN 透明, EN transparent + <mark> highlight + keyboard, hit_count ${hitsBefore} -> ${hitsAfterCn1} -> ${hitsAfterCn2} -> ${hitsAfterEn})`)

    await page.locator('dialog.drawer').getByRole('button', { name: '编辑' }).click()
    await page.locator('dialog.drawer textarea[name="content"]').fill('商品预览图默认输出宽度 1200px，背景透明并保留阴影。')
    await page.locator('dialog.drawer input[name="reason"]').fill('补全阴影说明')
    await page.locator('dialog.drawer').getByRole('button', { name: '保存修改' }).click()
    await page.locator('dialog.drawer').getByText('v2').first().waitFor({ state: 'visible' })

    await page.locator('dialog.drawer').getByRole('button', { name: '替代' }).click()
    await page.locator('dialog.drawer input[name="title"]').fill('新版预览图宽度')
    await page.locator('dialog.drawer textarea[name="content"]').fill('商品预览图默认输出宽度 1600px，背景透明。')
    await page.locator('dialog.drawer input[name="reason"]').fill('高清屏升级')
    await page.locator('dialog.drawer').getByRole('button', { name: '确认替代' }).click()
    await page.locator('dialog.drawer').getByText('已替代').waitFor({ state: 'visible' })

    await page.locator('dialog.drawer').getByRole('button', { name: '历史与 Diff' }).click()
    await page.locator('dialog.drawer').getByText('版本历史 · 3').waitFor({ state: 'visible' })
    if (shotsDir) await page.screenshot({ path: join(shotsDir, '1440-light-diff-drawer.png') })
    await page.locator('dialog.drawer').getByRole('button', { name: /回滚至 v1/ }).click()
    await page.locator('dialog.drawer input[name="reason"]').fill('测试追加式回滚')
    await page.locator('dialog.drawer').getByRole('button', { name: '确认回滚' }).click()
    await page.locator('dialog.drawer').getByText('版本历史 · 4').waitFor({ state: 'visible' })

    await page.locator('dialog.drawer').getByRole('button', { name: '详情' }).click()
    await page.locator('dialog.drawer').getByRole('button', { name: '查看原始会话' }).click()
    await page.locator('.msg-card.highlighted').waitFor({ state: 'visible' })
    await page.keyboard.press('Escape')
    await page.keyboard.press('Escape')
    console.log('✓ Memory edit -> supersede -> diff -> revert -> source session jump')

    await page.goto(`${baseUrl}/#conflicts`)
    await page.waitForSelector('article.card')
    const conflictText = await page.locator('main').innerText()
    assert.ok(conflictText.includes('1200px') && conflictText.includes('1600px'), 'Conflict A/B should show 1200px vs 1600px')
    await page.locator('main').getByRole('button', { name: '保留 B 替代 A' }).first().click()
    await page.locator('main input[name="reason"]').fill('确认采用 1600px')
    await page.locator('main').getByRole('button', { name: '确认裁决' }).click()
    await page.getByText('暂无待处理冲突').waitFor({ state: 'visible' })
    console.log('✓ Conflict center detection and resolution')

    await page.goto(`${baseUrl}/#projects`)
    await page.getByRole('tab', { name: '关联路径与设备' }).click()
    const rulesText = await page.locator('main').innerText()
    assert.ok(rulesText.includes('WORK-PC') && rulesText.includes('MACBOOK') && rulesText.includes('记忆中心'), 'Project rules tab should list devices, paths, and aliases')

    await page.getByRole('tab', { name: '一键接续' }).click()
    await page.locator('.mh-file').filter({hasText:'guide.txt'}).getByText('本机可用',{exact:true}).waitFor()
    await page.locator('.mh-file').filter({hasText:'remote-source.psd'}).getByText('本机未找到',{exact:true}).waitFor()
    await page.getByRole('tab', { name: 'Markdown' }).click()
    assert.ok((await page.locator('pre.code-block').innerText()).includes('memory-hub'), 'Inline project handoff Markdown should preview current project')
    await page.getByRole('tab', { name: 'JSON 载荷' }).click()
    assert.equal(JSON.parse(await page.locator('pre.code-block').innerText()).project.id, 'proj-hub')
    if (shotsDir) await page.screenshot({ path: join(shotsDir, '1440-light-project-handoff-tab.png'), fullPage: false })

    await page.locator('input[aria-label="筛选项目"]').fill('storefront')
    await page.waitForTimeout(150)
    assert.ok((await page.locator('button.resume-shortcut').getAttribute('title') || '').includes('storefront-ui'), 'Topbar shortcut should track filtered active project')
    await page.locator('button.resume-shortcut').click()
    await page.waitForURL(/#handoff\?id=proj-shop/)
    await page.locator('select[aria-label="选择项目"]').waitFor({ state: 'visible' })
    assert.equal(await page.locator('select[aria-label="选择项目"]').inputValue(), 'proj-shop')
    await page.goto(`${baseUrl}/#overview`)
    assert.ok((await page.locator('button.resume-shortcut').getAttribute('title') || '').includes('storefront-ui'), 'Topbar shortcut should retain last active project across pages')

    await page.goto(`${baseUrl}/#projects?id=proj-hub`)
    await page.getByRole('tab', { name: /记忆/ }).click()
    await page.locator('main').getByRole('button', { name: '新建记忆' }).click()
    await page.locator('dialog.drawer select[name="status"]').selectOption('candidate')
    await page.locator('dialog.drawer input[name="topic_key"]').fill('ui.acceptance')
    await page.locator('dialog.drawer input[name="title"]').fill('联调验收记忆')
    await page.locator('dialog.drawer textarea[name="content"]').fill('初始候选结论：测试审批、编辑、遗忘与恢复闭环。')
    await page.locator('dialog.drawer input[name="reason"]').fill('联调创建候选')
    await page.locator('dialog.drawer').getByRole('button', { name: '创建记忆' }).click()
    await page.locator('dialog.drawer').getByText('待审核',{exact:true}).first().waitFor({ state: 'visible' })
    await page.locator('dialog.drawer').getByRole('button', { name: '审核通过' }).click()
    await page.locator('dialog.drawer input[name="reason"]').fill('确认通过审批')
    await page.locator('dialog.drawer').getByRole('button', { name: '确认审核通过' }).click()
    await page.locator('dialog.drawer').getByText('已生效',{exact:true}).first().waitFor({ state: 'visible' })
    await page.locator('dialog.drawer').getByRole('button', { name: '编辑' }).click()
    await page.locator('dialog.drawer textarea[name="content"]').fill('更新后正式结论：审批并修改完成。')
    await page.locator('dialog.drawer input[name="reason"]').fill('联调修改')
    await page.locator('dialog.drawer').getByRole('button', { name: '保存修改' }).click()
    await page.locator('dialog.drawer').getByText('v3').first().waitFor({ state: 'visible' })
    await page.locator('dialog.drawer').getByRole('button', { name: '遗忘' }).click()
    await page.locator('dialog.drawer input[name="reason"]').fill('测试软删除')
    await page.locator('dialog.drawer').getByRole('button', { name: '确认遗忘' }).click()
    await page.locator('dialog.drawer').getByText('已遗忘').first().waitFor({ state: 'visible' })
    await page.locator('dialog.drawer').getByRole('button', { name: '恢复' }).click()
    await page.locator('dialog.drawer input[name="reason"]').fill('测试恢复')
    await page.locator('dialog.drawer').getByRole('button', { name: '确认恢复' }).click()
    await page.locator('dialog.drawer').getByText('已生效',{exact:true}).first().waitFor({ state: 'visible' })
    await page.locator('dialog.drawer').getByText('v5').first().waitFor({ state: 'visible' })
    await page.keyboard.press('Escape')
    console.log('✓ Memory create (candidate) -> approve -> edit -> forget -> restore (v1 -> v5)')

    await page.goto(`${baseUrl}/#projects`)
    await page.getByRole('button', { name: '新建项目' }).click()
    await page.locator('dialog.drawer input[data-focus]').fill('验收测试项目')
    await page.locator('dialog.drawer textarea').first().fill('验证新建与编辑项目规则')
    await page.locator('dialog.drawer textarea').nth(1).fill(join(dir, 'custom-rule-dir'))
    await page.locator('dialog.drawer textarea').nth(2).fill('acceptance-alias')
    await page.locator('dialog.drawer').getByRole('button', { name: '创建项目' }).click()
    await page.waitForTimeout(300)
    assert.ok((await page.locator('main').innerText()).includes('验收测试项目'))

    const createdProj = await page.evaluate(async () => (await (await fetch('/api/projects')).json()).find(p => p.name === '验收测试项目'))
    assert.ok(createdProj?.id, 'Created project should exist in API')
    await page.getByRole('button', { name: '编辑规则' }).click()
    await page.locator('dialog.drawer textarea').nth(2).fill('acceptance-alias\nmerged-check')
    await page.locator('dialog.drawer').getByRole('button', { name: '保存规则' }).click()
    await page.waitForTimeout(250)
    await page.getByRole('tab', { name: '关联路径与设备' }).click()
    assert.ok((await page.locator('main').innerText()).includes('merged-check'), 'Updated project alias should persist')

    await page.goto(`${baseUrl}/#projects?id=proj-shop`)
    await page.getByRole('tab', { name: /历史会话/ }).click()
    const moveSel = page.locator('select[aria-label="调整 商品详情页导出尺寸确认 所属项目"]')
    await moveSel.waitFor({ state: 'visible' })
    await moveSel.selectOption(createdProj.id)
    await page.getByText('已调整会话归属项目').waitFor({ state: 'visible' })
    await page.goto(`${baseUrl}/#projects?id=${createdProj.id}`)
    await page.getByRole('tab', { name: /历史会话/ }).click()
    await page.getByText('商品详情页导出尺寸确认').waitFor({ state: 'visible' })
    await page.getByText('已固定').waitFor({ state: 'visible' })

    await page.getByRole('button', { name: '编辑规则' }).click()
    await page.locator('dialog.drawer').getByLabel('目标项目').selectOption('proj-hub')
    await page.locator('dialog.drawer').getByRole('button', { name: '合并项目' }).click()
    await page.locator('dialog.drawer').getByRole('button', { name: '确认合并' }).click()
    await page.waitForURL(/#projects\?id=proj-hub/)
    await page.getByText('已合并项目会话与记忆').waitFor({ state: 'visible' })
    const afterMerge = await page.evaluate(async id => ({
      projects: await (await fetch('/api/projects')).json(),
      sessions: await (await fetch('/api/sessions?project_id=proj-hub')).json(),
    }), createdProj.id)
    assert.ok(!afterMerge.projects.some(p => p.id === createdProj.id), 'Merged source project should be removed')
    assert.ok(afterMerge.sessions.some(s => s.id === 'codex:s7'), 'Reassigned session should move to merge target')
    console.log('✓ Project 5 tabs + inline handoff + topbar shortcut sync + rules edit + session reassign + project merge')

    await page.goto(`${baseUrl}/#handoff?id=proj-hub`)
    await page.locator('.mh-file').filter({hasText:'guide.txt'}).getByText('本机可用',{exact:true}).waitFor()
    await page.locator('.mh-file').filter({hasText:'remote-source.psd'}).getByText('本机未找到',{exact:true}).waitFor()
    await page.getByRole('button', { name: '复制接续说明' }).click()
    await page.getByText('已复制到剪贴板').waitFor({ state: 'visible' })
    const clipText = await page.evaluate(() => navigator.clipboard.readText())
    assert.ok(clipText.includes('请继续「memory-hub」项目'), 'Clipboard prompt missing project header')
    const [mdDl] = await Promise.all([
      page.waitForEvent('download'),
      page.getByRole('button', { name: '导出 .md' }).click(),
    ])
    const mdText = readFileSync(await mdDl.path(), 'utf8')
    assert.ok(mdText.includes('# memory-hub · 项目接续') && mdText.includes('本机可用'), 'Downloaded Markdown missing expected sections')
    await page.getByRole('tab', { name: 'Markdown' }).click()
    assert.ok((await page.locator('pre.code-block').innerText()).includes('1600px') || (await page.locator('pre.code-block').innerText()).includes('memory-hub'))
    await page.getByRole('tab', { name: 'JSON 载荷' }).click()
    assert.ok(JSON.parse(await page.locator('pre.code-block').innerText()).project.id === 'proj-hub')
    console.log('✓ Projects create + Handoff copy Prompt + Markdown download + structured/Markdown/JSON + path availability')

    await page.goto(`${baseUrl}/#coverage`)
    await page.locator('main').getByText(/Alma memories 表为空/).first().waitFor()
    const sourceTable=page.getByRole('region',{name:'来源导入记录'})
    assert.equal(await sourceTable.locator('article').count(),6)
    const codexRow=sourceTable.getByRole('article',{name:'Codex',exact:true})
    assert.equal(await codexRow.locator('[data-label="消息"]').innerText(),'1,235')
    assert.equal(await codexRow.locator('[data-label="会话"]').innerText(),'2')
    assert.equal(Number(await codexRow.locator('[data-label="记忆"]').innerText()), db.prepare("SELECT COUNT(*) AS n FROM memories m JOIN sessions s ON s.id=m.source_session_id WHERE s.source='codex'").get().n)
    await page.getByRole('button', { name: '从已导入会话提炼候选记忆' }).click()
    await page.getByText(/离线提炼完成/).waitFor({ state: 'visible' })
    console.log('✓ Six source rows and real counts + Alma empty-memories warning + offline extract')

    await page.goto(`${baseUrl}/#settings`)
    await page.getByRole('button',{ name:'MCP 接入',exact:true }).click()
    await page.getByText('memory_search',{exact:true}).first().waitFor()
    await page.getByRole('button',{ name:'手动同步',exact:true }).click()
    const [dl] = await Promise.all([
      page.waitForEvent('download'),
      page.getByRole('button', { name: '导出 Bundle JSON' }).click(),
    ])
    const dlPath = await dl.path()
    const exportedJson = readFileSync(dlPath, 'utf8')
    const bundleObj = JSON.parse(exportedJson)
    assert.ok(!/sk-[A-Za-z0-9_-]{12,}|pass-123/i.test(exportedJson), 'Exported bundle must not contain secrets')
    const bundleFile = join(dir, 'import-test.json')
    writeFileSync(bundleFile, exportedJson, 'utf8')
    await page.locator('input[type="file"]').setInputFiles(bundleFile)
    await page.getByText('合并预览 · import-test.json').waitFor({ state: 'visible' })
    await page.getByRole('button', { name: '确认合入' }).click()
    await page.getByText(/已合入/).waitFor({ state: 'visible' })

    await page.getByRole('button',{ name:'模型与订阅',exact:true }).click()
    await page.getByLabel('网关 Endpoint URL').fill('http://127.0.0.1:18080/v1')
    await page.getByLabel('模型名称').fill('local-test-model')
    await page.getByRole('button', { name: '保存网关设置' }).click()
    await page.getByText('Magpie 网关设置已保存').waitFor({ state: 'visible' })

    await page.getByRole('button',{ name:'手动同步',exact:true }).click()
    await page.getByLabel(/WebDAV 地址/).fill(dav.url)
    await page.getByLabel('远端文件名').fill('ui-test.json')
    await page.getByLabel('用户名').fill('tester')
    await page.getByLabel(/密码/).fill('pass-123')
    await page.getByRole('button', { name: '保存 WebDAV' }).click()
    await page.getByText('WebDAV 设置已保存').waitFor({ state: 'visible' })
    await page.getByRole('button', { name: '测试连接' }).click()
    await page.getByText('WebDAV 连接测试通过').first().waitFor({ state: 'visible' })
    await page.getByRole('button', { name: '推送', exact:true }).click()
    await page.getByRole('button',{name:'确认推送',exact:true}).click()
    await page.getByText('WebDAV 推送成功').first().waitFor({ state: 'visible' })
    await page.getByRole('button', { name: '拉取并预览' }).click()
    await page.getByText('合并预览 · WebDAV 远端同步包').waitFor({ state: 'visible' })
    const davPreview = page.locator('section[aria-label="WebDAV / NAS 同步"] section[aria-label="合并预览"]')
    assert.equal(await davPreview.count(),1,'远端合入预览和操作要在同一区域')
    await davPreview.getByRole('button',{name:'确认合入'}).waitFor()
    await page.getByText('WebDAV 远端', { exact: true }).waitFor({ state: 'visible' })
    await page.getByRole('button', { name: '确认合入' }).click()
    await page.getByText(/已合入/).waitFor({ state: 'visible' })
    console.log('✓ Settings Bundle export/preview/confirm + Magpie save + WebDAV test/push/pull/confirm + MCP')

    assert.equal(errors.length, 0, `Browser errors detected:\n${errors.join('\n')}`)
    assert.equal(warnings.length, 0, `React/console warnings detected:\n${warnings.join('\n')}`)
    assert.ok(bundleObj && typeof bundleObj === 'object')
    console.log(`ALL PLAYWRIGHT CHECKS PASSED (${process.env.UI_DEV === '1' ? 'dev' : 'dist'} mode: 0 console/page/HTTP errors, 0 React warnings)`)
  } finally {
    await browser.close()
    await vite?.close()
    await new Promise(done => server.close(done))
    await dav.close()
    db.close()
    rmSync(dir, { recursive: true, force: true })
  }
}

main().catch(err => { console.error(err); process.exitCode = 1 })
