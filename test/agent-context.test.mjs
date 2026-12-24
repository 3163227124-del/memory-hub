import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { once } from 'node:events'
import { dirname, join } from 'node:path'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { spawn, spawnSync } from 'node:child_process'
import { createApp } from '../server/app.js'
import { openDb, now } from '../server/db.js'
import { saveProject, saveLocal, pathKey } from '../server/projects.js'
import { createVersioning } from '../server/versioning.mjs'
import { device } from '../server/history/store.mjs'
import { sharedContext } from '../server/agents/context.mjs'
import { registerAgents } from '../server/agents/setup.mjs'
import { registerRefreshPort } from '../server/agents/refresh.mjs'

const root = fileURLToPath(new URL('../',import.meta.url))
function setup(t) {
  const home = mkdtempSync(join(root, '.test-agent-home-'))
  const file = join(home, "共享 记忆's.db")
  const db = openDb(file)
  const v = createVersioning(db)
  const cwd = join(home,'studio')
  const project = saveProject(db, {name:'作品', paths:[cwd]})
  const other = saveProject(db, {name:'作品', paths:[cwd+'2']})
  v.create({title:'语言',content:'使用中文'})
  v.create({title:'交付',content:'输出透明背景',project_id:project.id})
  v.create({title:'其他',content:'另一项目内容',project_id:other.id})
  t.after(()=>{db.close();rmSync(home,{recursive:true,force:true})})
  return { home, file, cwd, db, v, project, other }
}

test('共享记忆按当前设备路径隔离，排除待审、遗忘、冲突、原文与歧义', t => {
  const { home, cwd, db, v, project, other } = setup(t)
  const add = (title,content,status='active') => v.create({ title, content, project_id:project.id, status })
  const pending = add('待审','暂存内容','candidate')
  const removed = add('删除','已忘内容')
  v.action(removed.id,'forget',{})
  add('宽度','宽度 1200px')
  add('宽度','宽度 1600px')
  assert.ok(v.conflicts('open').length)
  const result = sharedContext(db,join(cwd,'src'))
  assert.equal(result.projectName,project.name)
  assert.deepEqual(result.memories.map(m=>m.content),['使用中文','输出透明背景'])
  for (const path of ['',cwd+'-backup',join(home,'other','studio'),cwd+'/../studio2','relative',join(cwd,'[REDACTED]'), join(cwd,'a'.repeat(48))]) {
    assert.deepEqual(sharedContext(db,path).memories.map(m=>m.content),['使用中文'])
  }
  v.action(pending.id,'approve',{})
  assert.match(sharedContext(db,cwd).context,/暂存内容/)
  const observed = pathKey(join(home,'new-root'))
  saveLocal(db, project.id, {observed:[[device(),observed]],aliases:[]})
  saveLocal(db, other.id, {observed:[['other-device',observed]],aliases:[]})
  assert.match(sharedContext(db,observed+'/src').context,/输出透明背景/)
  saveLocal(db, other.id, {observed:[[device(),observed]],aliases:[]})
  assert.equal(sharedContext(db,observed).projectName,null)
  for (let i=0;i<12;i++) add('进度'+i,'内容'.repeat(400))
  assert.ok(sharedContext(db,cwd).context.length <= 3100)
})

test('三个启动钩子、Alma 插件、预览和 MCP 按工作目录读取同一库，重复接入与移除保留其他设置',async t=>{
  const { home, file, db, cwd, project } = setup(t)
  const app = createApp({db,agentHome:home,peerOptions:{stateFile:null}})
  const http = app.listen(0,'127.0.0.1')
  await once(http,'listening')
  const origin = 'http://127.0.0.1:' + http.address().port
  try {
    async function api(body,expected=200,path='/agents') {
      const res = await fetch(origin+'/api'+path,body ? { method:'POST',headers:{Origin:origin,'Content-Type':'application/json'},body:JSON.stringify(body) } : {})
      const result = await res.json()
      assert.equal(res.status,expected,JSON.stringify(result))
      return result
    }
    const config = (client,action='enable')=>api({client,action,confirm:true})
    await api({client:'codex',action:'enable'},403)
    await api({client:'../x',action:'enable',confirm:true},400)
    const expected = await api({cwd},200,'/agents/context')
    assert.equal(expected.memories.length,2)
    const existing = { untouched:'private-fixture',hooks:{SessionStart:[{hooks:[{type:'command',command:'existing'}]}]} }
    const input = JSON.stringify({hook_event_name:'SessionStart',cwd,source:'startup'})
    const options = { input, encoding:'utf8',timeout:5000,windowsHide:true }
    const handlers = []
    for(const [client,folder,name] of [['codex','.codex','hooks.json'],['gemini','.gemini','settings.json'],['claude','.claude','settings.json']]) {
      const path = join(home,folder,name)
      mkdirSync(join(home,folder))
      writeFileSync(path,JSON.stringify(existing))
      assert.equal((await config(client)).installed,true)
      await config(client)
      const groups = JSON.parse(readFileSync(path,'utf8')).hooks.SessionStart
      assert.equal(groups.length,2)
      const handler = groups[1].hooks[0]
      assert.equal(handler.timeout, client === 'gemini' ? 10000 : 10)
      const run = () => {
        if (handler.args) return runAsync(handler.command,handler.args,options)
        return process.platform === 'win32'
          ? runAsync('powershell.exe',['-NoProfile','-NonInteractive','-Command',handler.command],options)
          : runAsync('/bin/sh',['-c',handler.command],options)
      }
      handlers.push(run)
      const status = async () => (await api()).find(row=>row.client===client)
      await api({cwd},200,'/agents/context')
      assert.equal((await status()).lastReadAt,null)
      const result = await run()
      assert.equal(result.status,0,result.stderr)
      assert.equal(JSON.parse(result.stdout).hookSpecificOutput.additionalContext,expected.context)
      assert.equal((await status()).lastReadCount,2)
      assert.ok(Date.parse((await status()).lastReadAt))
      assert.equal((await config(client,'disable')).installed,false)
      assert.equal((await status()).lastReadAt,null)
      assert.deepEqual(JSON.parse(readFileSync(path,'utf8')),existing)
    }
    assert.ok(!JSON.stringify(await api()).includes('private-fixture'))
    const invalid = join(home,'.gemini','settings.json')
    writeFileSync(invalid,'{malformed')
    await api({client:'gemini',action:'enable',confirm:true},409)
    assert.equal(readFileSync(invalid,'utf8'),'{malformed')
    const hook = join(root,'server','agents','session-start.mjs')
    const missing = join(home,'missing.db')
    assert.deepEqual(JSON.parse(spawnSync(process.execPath,[hook,missing],options).stdout),{})
    assert.equal(existsSync(missing),false)
    const frames = [
      {id:1,method:'initialize',params:{protocolVersion:'2025-11-25',clientInfo:{name:'fixture',version:'1'}}},
      {method:'notifications/initialized'},
      {id:2,method:'tools/call',params:{name:'memory_list',arguments:{cwd}}},
      {id:3,method:'tools/call',params:{name:'memory_add',arguments:{
        title:'新进度',content:'已确认新版本',project_id:project.id,status:'active'
      }}},
      {id:4,method:'tools/call',params:{name:'memory_list',arguments:{cwd,status:'candidate'}}}
    ].map(item=>JSON.stringify({jsonrpc:'2.0',...item})).join('\n')+'\n'
    const mcp = spawnSync(process.execPath,[join(root,'server','mcp.ts')],{...options,input:frames,env:{...process.env,MEMORY_HUB_DB:file}})
    assert.equal(mcp.status,0,mcp.stderr)
    const [,list,created,invalidArgs] = mcp.stdout.trim().split('\n').map(line=>JSON.parse(line))
    assert.deepEqual(JSON.parse(list.result.content[0].text),expected.memories)
    assert.equal(created.result.isError,false)
    assert.equal(invalidArgs.error.code,-32602)
    for (const run of handlers) assert.match(JSON.parse((await run()).stdout).hookSpecificOutput.additionalContext,/已确认新版本/)
    await config('alma')
    const data = process.platform==='win32' ? join(home,'AppData','Roaming') : process.platform==='darwin' ? join(home,'Library','Application Support') : join(home,'.config')
    const folder = join(data,'Alma','plugins','memory-hub-context')
    const plugin = await import(pathToFileURL(join(folder,'main.js')))
    let send
    const messages = [{role:'user'}]
    const instance = plugin.activate({
      workspace:{rootPath:cwd},
      events:{on:(event,fn)=>{assert.equal(event,'chat.message.willSend');send=fn;return {dispose(){}}}},
      chat:{getActiveThread:async()=>({id:'first'}),getMessages:async()=>messages}
    })
    const output = {}
    await send({content:'后台消息',threadId:'other'},output)
    assert.deepEqual(output,{})
    await send({content:'继续做',threadId:'first'},output)
    assert.equal((await api()).find(item=>item.client==='alma').lastReadCount,3)
    assert.match(output.content,/已确认新版本/)
    assert.ok(output.content.endsWith('继续做'))
    messages.push({role:'user'})
    const followup = {}
    await send({content:'第二条',threadId:'first'},followup)
    assert.deepEqual(followup,{})
    instance.dispose()
    await config('alma','disable')
    assert.equal(existsSync(folder),false)
  } finally {
    http.closeAllConnections()
    await new Promise(resolve=>http.close(resolve))
  }
})

function runAsync(cmd, args, { input = '', env, cwd, timeout = 15000 } = {}) {
  return new Promise(resolve => {
    const child = spawn(cmd, args, { env, cwd, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })
    let stdout = '', stderr = '', timedOut = false
    const timer = setTimeout(() => { timedOut = true; child.kill() }, timeout)
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', d => { stdout += d })
    child.stderr.on('data', d => { stderr += d })
    child.on('close', status => { clearTimeout(timer); resolve({ status, stdout, stderr, timedOut }) })
    child.on('error', err => { clearTimeout(timer); resolve({ status: null, stdout, stderr, err: err.message, timedOut }) })
    if (input) child.stdin.write(input)
    child.stdin.end()
  })
}

function makeMockRoutes(db, home, refresh) {
  const routes = {}
  registerAgents({
    get: (path, fn) => { routes['GET ' + path] = fn },
    post: (path, fn) => { routes['POST ' + path] = fn },
    db, home, refresh
  })
  return {
    status: (localPort = 4177) => routes['GET /agents']({ socket: { localPort } }),
    call: (body, localPort = 4177) => routes['POST /agents']({
      headers: { origin: 'http://127.0.0.1:' + localPort, host: '127.0.0.1:' + localPort },
      socket: { localPort },
      body
    }),
    context: body => routes['POST /agents/context']({ body })
  }
}

test('session-start 在读事务前触发轻量刷新，并处理 BOM、Windows \\\\?\\ 路径、去重和异常输入', async t => {
  const { file, db, v, cwd, project } = setup(t)
  const hook = join(root, 'server', 'agents', 'session-start.mjs')
  let refreshHits = 0
  let refreshMode = 'write'
  const refreshServer = http.createServer((req, res) => {
    req.resume()
    req.on('end', () => {
      refreshHits++
      if (req.url === '/api/agents/refresh' && refreshMode === 'write') {
        v.create({ title: '刷新后', content: 'REFRESHED_MARKER', project_id: project.id })
        res.writeHead(200, { 'Content-Type': 'application/json', Connection: 'keep-alive' })
        res.end('{"ok":true}')
        return
      }
      res.writeHead(500, { 'Content-Type': 'application/json' })
      res.end('{"error":"fail"}')
    })
  })
  await new Promise(resolve => refreshServer.listen(0, '127.0.0.1', resolve))
  t.after(() => { refreshServer.closeAllConnections(); return new Promise(resolve => refreshServer.close(resolve)) })

  db.prepare("INSERT INTO sync_settings(key,value_json,updated_at) VALUES('continuity',?,?)")
    .run(JSON.stringify({ enabled: true, autoRemember: true }), now())
  registerRefreshPort(db, refreshServer.address().port)

  const runHook = (payload, dbPath = file) => runAsync(process.execPath, ['--no-warnings', hook, dbPath], {
    input: typeof payload === 'string' ? payload : JSON.stringify(payload),
    timeout: 5000
  })

  const refreshed = await runHook('\uFEFF' + JSON.stringify({ hook_event_name: 'SessionStart', cwd, source: 'startup' }))
  assert.equal(refreshed.timedOut, false)
  assert.equal(refreshed.status, 0, refreshed.stderr)
  assert.equal(refreshHits, 1)
  assert.match(JSON.parse(refreshed.stdout).hookSpecificOutput.additionalContext, /REFRESHED_MARKER/)

  refreshMode = 'error'
  const fallback = await runHook({ hook_event_name: 'SessionStart', cwd, source: 'clear' })
  assert.equal(fallback.status, 0)
  assert.equal(refreshHits, 2)
  assert.match(JSON.parse(fallback.stdout).hookSpecificOutput.additionalContext, /REFRESHED_MARKER/)

  const compact = await runHook({ hook_event_name: 'SessionStart', cwd, source: 'compact' })
  assert.match(JSON.parse(compact.stdout).hookSpecificOutput.additionalContext, /REFRESHED_MARKER/)

  const noSource = await runHook({ hook_event_name: 'SessionStart', cwd })
  assert.match(JSON.parse(noSource.stdout).hookSpecificOutput.additionalContext, /REFRESHED_MARKER/)

  const hitsBeforeSkip = refreshHits
  for (const source of ['resume', 'fork']) {
    const skipped = await runHook({ hook_event_name: 'SessionStart', cwd, source })
    assert.deepEqual(JSON.parse(skipped.stdout), {})
  }
  assert.equal(refreshHits, hitsBeforeSkip)
  const geminiResume = await runAsync(process.execPath, ['--no-warnings',hook,file,'gemini'], {
    input: JSON.stringify({hook_event_name:'SessionStart',cwd,source:'resume'})
  })
  const resumedContext = JSON.parse(geminiResume.stdout).hookSpecificOutput.additionalContext
  assert.equal(resumedContext.match(/REFRESHED_MARKER/g)?.length, 1)

  if (process.platform === 'win32') {
    const ext = await runHook({ hook_event_name: 'SessionStart', cwd: '\\\\?\\' + cwd, source: 'startup' })
    assert.match(JSON.parse(ext.stdout).hookSpecificOutput.additionalContext, /输出透明背景/)
    const unc = await runHook({ hook_event_name: 'SessionStart', cwd: '\\\\?\\UNC\\server\\share\\proj', source: 'startup' })
    assert.doesNotMatch(JSON.parse(unc.stdout).hookSpecificOutput.additionalContext, /输出透明背景/)
  }

  for (const bad of ['{broken', 'x'.repeat(70000), JSON.stringify({ hook_event_name: 'Stop', cwd }), JSON.stringify({ hook_event_name: 'SessionStart', cwd: 123 })]) {
    assert.deepEqual(JSON.parse((await runHook(bad)).stdout), {})
  }
  assert.deepEqual(JSON.parse((await runAsync(process.execPath, ['--no-warnings', hook], { input: '{}' })).stdout), {})
})

test('setup 兼容旧配置升级与端口变更，保持异源冲突保护、环境变量路径和 refresh 回调', async t => {
  const { home, file, db, v, cwd, project } = setup(t)
  const entry = join(root, 'server', 'agents', 'session-start.mjs')
  const order = []
  const routes = makeMockRoutes(db, home, async () => {
    order.push('refresh')
    v.create({ title: '接口刷新', content: 'API_REFRESHED', project_id: project.id })
  })
  const ctx = await routes.context({ cwd })
  assert.deepEqual(order, ['refresh'])
  assert.match(ctx.context, /API_REFRESHED/)

  const failingRoutes = makeMockRoutes(db, home, async () => { throw new Error('refresh boom') })
  assert.match((await failingRoutes.context({ cwd })).context, /API_REFRESHED/)
  await assert.rejects(() => failingRoutes.context({ cwd: 42 }), err => err.statusCode === 400)

  // Legacy Claude shell hook + old timeout should be recognized as outdated, upgraded in place, and removed cleanly.
  const quote = value => process.platform === 'win32'
    ? "'" + value.replaceAll("'", "''") + "'"
    : "'" + value.replaceAll("'", "'\\''") + "'"
  const legacyCmd = (process.platform === 'win32' ? '& ' : '') + [process.execPath, '--no-warnings', entry, file].map(quote).join(' ')
  const claudeFile = join(home, '.claude', 'settings.json')
  mkdirSync(dirname(claudeFile), { recursive: true })
  const userHook = { hooks: [{ type: 'command', command: 'echo user' }] }
  writeFileSync(claudeFile, '\uFEFF' + JSON.stringify({
    keep: true,
    hooks: { SessionStart: [userHook, { matcher: 'startup', hooks: [{ type: 'command', command: legacyCmd, timeout: 4 }] }] }
  }))
  let status = routes.status().find(item => item.client === 'claude')
  assert.equal(status.installed, true)
  assert.equal(status.foreign, false)
  assert.equal(status.outdated, true)
  routes.call({ client: 'claude', action: 'enable', confirm: true })
  const upgraded = JSON.parse(readFileSync(claudeFile, 'utf8'))
  assert.equal(upgraded.hooks.SessionStart.length, 2)
  assert.deepEqual(upgraded.hooks.SessionStart[1].hooks[0].args, ['--no-warnings', entry, file, 'claude'])
  assert.equal(upgraded.hooks.SessionStart[1].hooks[0].timeout, 10)
  assert.equal(routes.status().find(item => item.client === 'claude').outdated, undefined)
  routes.call({ client: 'claude', action: 'disable', confirm: true })
  assert.deepEqual(JSON.parse(readFileSync(claudeFile, 'utf8')), { keep: true, hooks: { SessionStart: [userHook] } })

  // Foreign hook pointing to a different DB must stay blocked on enable and untouched on disable.
  const foreignFile = join(home, '.codex', 'hooks.json')
  mkdirSync(dirname(foreignFile), { recursive: true })
  const foreignConfig = { hooks: { SessionStart: [{ hooks: [{ type: 'command', command: process.execPath, args: ['--no-warnings', entry, join(home, 'other.db')], timeout: 10 }] }] } }
  writeFileSync(foreignFile, JSON.stringify(foreignConfig))
  assert.equal(routes.status().find(item => item.client === 'codex').foreign, true)
  assert.throws(() => routes.call({ client: 'codex', action: 'enable', confirm: true }), err => err.statusCode === 409)
  assert.equal(routes.call({ client: 'codex', action: 'disable', confirm: true }).installed, false)
  assert.deepEqual(JSON.parse(readFileSync(foreignFile, 'utf8')), foreignConfig)

  // Alma plugin upgrade on port change + rejecting unrelated plugin / extra files.
  routes.call({ client: 'alma', action: 'enable', confirm: true }, 4177)
  assert.equal(routes.status(4188).find(item => item.client === 'alma').outdated, true)
  routes.call({ client: 'alma', action: 'enable', confirm: true }, 4188)
  const dataDir = process.platform === 'win32' ? join(home, 'AppData', 'Roaming')
    : process.platform === 'darwin' ? join(home, 'Library', 'Application Support') : join(home, '.config')
  const almaDir = join(dataDir, 'Alma', 'plugins', 'memory-hub-context')
  assert.match(readFileSync(join(almaDir, 'main.js'), 'utf8'), /127\.0\.0\.1:4188/)
  assert.equal(routes.status(4188).find(item => item.client === 'alma').outdated, undefined)
  writeFileSync(join(almaDir, 'extra.txt'), 'keep')
  assert.ok(routes.status(4188).find(item => item.client === 'alma').error)
  assert.throws(() => routes.call({ client: 'alma', action: 'disable', confirm: true }, 4188), err => err.statusCode === 409)
  assert.equal(existsSync(join(almaDir, 'extra.txt')), true)

  // Verify GEMINI_CLI_HOME, CODEX_HOME, and CLAUDE_CONFIG_DIR env overrides in an isolated subprocess.
  const envBase = join(home, 'env-overrides')
  const envScript = [
    "import { openDb } from './server/db.js'",
    "import { registerAgents } from './server/agents/setup.mjs'",
    "const db = openDb(process.argv[1])",
    "const routes = {}",
    "registerAgents({ get:(p,f)=>routes['GET '+p]=f, post:(p,f)=>routes['POST '+p]=f, db })",
    "for (const client of ['codex','gemini','claude']) routes['POST /agents']({ headers:{origin:'http://127.0.0.1:4177',host:'127.0.0.1:4177'}, socket:{localPort:4177}, body:{client,action:'enable',confirm:true} })",
    "db.close()"
  ].join(';')
  const envRun = await runAsync(process.execPath, ['--input-type=module', '-e', envScript, file], {
    cwd: root,
    env: {
      ...process.env,
      CODEX_HOME: join(envBase, 'codex'),
      GEMINI_CLI_HOME: join(envBase, 'gemini-home'),
      CLAUDE_CONFIG_DIR: join(envBase, 'claude')
    }
  })
  assert.equal(envRun.status, 0, envRun.stderr)
  assert.equal(existsSync(join(envBase, 'codex', 'hooks.json')), true)
  assert.equal(existsSync(join(envBase, 'gemini-home', '.gemini', 'settings.json')), true)
  assert.equal(existsSync(join(envBase, 'claude', 'settings.json')), true)
})

test('alma 插件保留其他转换结果、防止重复注入、兼容缺省 workspace 且离线不阻断', async t => {
  const { home, db, cwd } = setup(t)
  const routes = makeMockRoutes(db, home)
  const server = http.createServer(async (req, res) => {
    let body = ''
    req.setEncoding('utf8')
    for await (const chunk of req) body += chunk
    const payload = await routes.context(JSON.parse(body))
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify(payload))
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)) })
  routes.call({ client: 'alma', action: 'enable', confirm: true }, server.address().port)
  const dataDir = process.platform === 'win32' ? join(home, 'AppData', 'Roaming')
    : process.platform === 'darwin' ? join(home, 'Library', 'Application Support') : join(home, '.config')
  const plugin = await import(pathToFileURL(join(dataDir, 'Alma', 'plugins', 'memory-hub-context', 'main.js')))

  let send
  const messages = [{ role: 'user' }]
  const inst = plugin.activate({
    workspace: { rootPath: cwd },
    events: { on: (event, fn) => { assert.equal(event, 'chat.message.willSend'); send = fn; return { dispose() {} } } },
    chat: { getActiveThread: async () => ({ id: 't1' }), getMessages: async () => messages }
  })
  const transformed = { content: '前置转换\n原始任务' }
  await send({ content: '原始任务', threadId: 't1' }, transformed)
  assert.match(transformed.content, /^Memory Hub · 项目上下文。/)
  assert.ok(transformed.content.endsWith('前置转换\n原始任务'))

  const beforeRepeat = transformed.content
  await send({ content: '原始任务', threadId: 't1' }, transformed)
  assert.equal(transformed.content, beforeRepeat)

  const cancelled = { cancel: true, content: '取消' }
  await send({ content: '取消', threadId: 't1' }, cancelled)
  assert.equal(cancelled.content, '取消')
  inst.dispose()

  const noWs = plugin.activate({
    events: { on: (event, fn) => { send = fn; return { dispose() {} } } },
    chat: { getActiveThread: async () => ({ id: 't2' }), getMessages: async () => [{ role: 'user' }] }
  })
  const globalOnly = {}
  await send({ content: '全局任务', threadId: 't2' }, globalOnly)
  assert.match(globalOnly.content, /使用中文/)
  assert.doesNotMatch(globalOnly.content, /输出透明背景/)
  assert.ok(globalOnly.content.endsWith('全局任务'))
  noWs.dispose()
})

const codexBin = process.env.MH_CODEX_TEST_CLI || (process.platform === 'win32'
  ? join(process.env.APPDATA || '', 'npm', 'node_modules', '@openai', 'codex', 'bin', 'codex.js')
  : '')
test('本机 Codex CLI 离线回环验证：未信任跳过，信任后首轮注入且 resume/fork 不重复', { skip: !codexBin || !existsSync(codexBin) }, async t => {
  const { home, db, v } = setup(t)
  const codexHome = join(home, 'codex-home')
  const workdir = join(home, "proj dir's")
  mkdirSync(codexHome, { recursive: true })
  mkdirSync(workdir, { recursive: true })
  const proj = saveProject(db, { name: '作品', paths: [workdir] })
  v.create({ title: '全局标记', content: 'GLOBAL_MARKER_TEST' })
  const claudeDir = join(home,'claude-history')
  const transcript = join(claudeDir,'studio','example.jsonl')
  mkdirSync(dirname(transcript), { recursive:true })
  const app = createApp({db,agentHome:home,paths:{'claude-code':claudeDir},peerOptions:{stateFile:null}})
  const service = app.listen(0,'127.0.0.1')
  await once(service,'listening')
  const hubURL = 'http://127.0.0.1:' + service.address().port
  registerRefreshPort(db,service.address().port)
  t.after(async()=>{
    await app.locals.continuity.stop()
    service.closeAllConnections()
    await new Promise(resolve=>service.close(resolve))
  })
  await app.locals.continuity.configure({enabled:true,sources:['claude-code'],autoRemember:true})

  const requests = []
  const stub = http.createServer((req, res) => {
    let body = ''
    req.setEncoding('utf8')
    req.on('data', c => { body += c })
    req.on('end', () => {
      let parsed = null
      try { parsed = JSON.parse(body) } catch {}
      requests.push(parsed)
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      const msg = {
        id: 'resp_' + requests.length, object: 'response', created_at: Math.floor(Date.now() / 1000),
        status: 'completed', model: 'test-model',
        output: [{ id: 'msg_' + requests.length, type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'STUB_OK', annotations: [] }] }],
        usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 }
      }
      res.write('event: response.created\ndata: ' + JSON.stringify({ type: 'response.created', response: { ...msg, status: 'in_progress', output: [] } }) + '\n\n')
      res.write('event: response.output_item.done\ndata: ' + JSON.stringify({ type: 'response.output_item.done', output_index: 0, item: msg.output[0] }) + '\n\n')
      res.write('event: response.completed\ndata: ' + JSON.stringify({ type: 'response.completed', response: msg }) + '\n\n')
      res.end()
    })
  })
  await new Promise(resolve => stub.listen(0, '127.0.0.1', resolve))
  t.after(() => { stub.closeAllConnections(); return new Promise(resolve => stub.close(resolve)) })

  const setupResponse = await fetch(hubURL + '/api/agents', {
    method:'POST',headers:{Origin:hubURL,'Content-Type':'application/json'},
    body:JSON.stringify({ client:'codex',action:'enable',confirm:true })
  })
  assert.equal(setupResponse.status,200)
  await setupResponse.json()
  writeFileSync(join(codexHome, 'hooks.json'), readFileSync(join(home, '.codex', 'hooks.json'), 'utf8'))
  writeFileSync(join(codexHome, 'config.toml'), [
    'model = "test-model"',
    'model_provider = "stub"',
    '[model_providers.stub]',
    'name = "Stub"',
    'base_url = "http://127.0.0.1:' + stub.address().port + '/v1"',
    'wire_api = "responses"',
    'env_key = "STUB_API_KEY"'
  ].join('\n'))
  const env = { ...process.env, CODEX_HOME: codexHome, STUB_API_KEY: 'sk-stub-offline', NO_PROXY: '127.0.0.1,localhost', HTTP_PROXY: '', HTTPS_PROXY: '' }

  const untrusted = await runAsync(process.execPath, [codexBin, 'exec', '--skip-git-repo-check', '--ephemeral', '--json', '-C', workdir, 'TASK_UNTRUSTED'], { env, timeout: 25000 })
  assert.equal(untrusted.status, 0, untrusted.stderr)
  const untrustedBody = JSON.stringify(requests[0])
  assert.equal(untrustedBody.includes('GLOBAL_MARKER_TEST'), false)
  assert.equal(untrustedBody.includes('TASK_UNTRUSTED'), true)

  requests.length = 0
  // The new thread only gets a task. Its rule must come from the other
  // client's transcript, without polling, approving a candidate or calling MCP.
  writeFileSync(transcript, JSON.stringify({
    type:'user', sessionId:'example', uuid:'first-turn', cwd:workdir, timestamp:new Date().toISOString(),
    message:{ role:'user',content:'商品主图统一导出为宽 1200 px 的透明 PNG。' }
  }) + '\n')
  const task = '给批量导出加上失败重试'
  const start = await runAsync(process.execPath, [codexBin, 'exec', '--skip-git-repo-check', '--dangerously-bypass-hook-trust', '--json', '-C', workdir, task], { env, timeout: 25000 })
  assert.equal(start.status, 0, start.stderr)
  const startBody = JSON.stringify(requests[0])
  assert.equal((startBody.match(/GLOBAL_MARKER_TEST/g) || []).length, 1)
  assert.equal((startBody.match(/1200 px 的透明 PNG/g) || []).length, 1)
  assert.equal(startBody.includes('Memory Hub · 项目上下文。'), true)
  assert.ok(startBody.includes(task))
  assert.ok(startBody.indexOf('1200 px') < startBody.indexOf(task))
  const status = await (await fetch(hubURL+'/api/agents')).json()
  assert.equal(status.find(client=>client.client==='codex').lastReadCount,3)
  assert.equal(db.prepare('SELECT count(*) AS n FROM mcp_calls').get().n,0)
  assert.equal(db.prepare("SELECT project_id FROM memories WHERE source_session_id='claude-code:example'").get().project_id,proj.id)
  const threadId = start.stdout.split('\n').map(line => { try { return JSON.parse(line).thread_id } catch { return null } }).find(Boolean)
  assert.ok(threadId)

  requests.length = 0
  const resumed = await runAsync(process.execPath, [codexBin, 'exec', 'resume', '--skip-git-repo-check', '--dangerously-bypass-hook-trust', '--json', threadId, 'TASK_RESUME'], { env, cwd: workdir, timeout: 25000 })
  assert.equal(resumed.status, 0, resumed.stderr)
  const resumedBody = JSON.stringify(requests[0])
  assert.equal((resumedBody.match(/GLOBAL_MARKER_TEST/g) || []).length, 1)
  assert.equal((resumedBody.match(/Memory Hub · 项目上下文。/g) || []).length, 1)
  assert.equal(resumedBody.includes('TASK_RESUME'), true)

  requests.length = 0
  const forked = await runAsync(process.execPath, [codexBin, 'exec', 'fork', '--skip-git-repo-check', '--dangerously-bypass-hook-trust', '--json', threadId, 'TASK_FORK'], { env, cwd: workdir, timeout: 25000 })
  assert.equal(forked.status, 0, forked.stderr)
  const forkedBody = JSON.stringify(requests[0])
  assert.equal((forkedBody.match(/GLOBAL_MARKER_TEST/g) || []).length, 1)
  assert.equal((forkedBody.match(/Memory Hub · 项目上下文。/g) || []).length, 1)
  assert.equal(forkedBody.includes('TASK_FORK'), true)
})
