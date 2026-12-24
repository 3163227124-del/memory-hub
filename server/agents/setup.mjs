import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { dirname, join } from 'node:path'
import { homedir } from 'node:os'
import { fileURLToPath } from 'node:url'
import {
  lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmdirSync,
  unlinkSync, writeFileSync
} from 'node:fs'
import { localPath, localStat } from '../projects.js'
import { redact } from '../redact.js'
import { check } from '../util.js'
import { sharedContext } from './context.mjs'
import { registerRefreshPort } from './refresh.mjs'

const entry = fileURLToPath(new URL('./session-start.mjs', import.meta.url))
const windows = process.platform === 'win32'
const almaId = 'memory-hub-context'
const almaNames = ['manifest.json', 'package.json', 'main.js']
const conflict = '配置已被其他进程修改，请刷新后重试'
const scriptPattern = /(?:^|[\\/])agents[\\/]+session-start\.mjs(?:$|\s|['"])/i

function locations(home) {
  const root = home || homedir()
  const codex = (!home && process.env.CODEX_HOME) || join(root, '.codex')
  const gemini = (!home && process.env.GEMINI_CLI_HOME) || root
  const claude = (!home && process.env.CLAUDE_CONFIG_DIR) || join(root, '.claude')
  const data = windows ? (!home && process.env.APPDATA) || join(root, 'AppData', 'Roaming')
    : process.platform === 'darwin' ? join(root, 'Library', 'Application Support') : join(root, '.config')
  return {
    codex: join(codex, 'hooks.json'),
    gemini: join(gemini, '.gemini', 'settings.json'),
    claude: join(claude, 'settings.json'),
    alma: join(data, 'Alma', 'plugins', almaId)
  }
}

function handler(client, file) {
  const args = ['--no-warnings', entry, file, client]
  if (client === 'claude') return { type: 'command', command: process.execPath, args, timeout: 10 }
  const quote = value => windows ? "'" + value.replaceAll("'", "''") + "'"
    : "'" + value.replaceAll("'", "'\\''") + "'"
  const command = (windows ? '& ' : '') + [process.execPath, ...args].map(quote).join(' ')
  return { type: 'command', command, timeout: client === 'gemini' ? 10000 : 10 }
}

const normTarget = value => windows ? value.replaceAll('/', '\\').toLowerCase() : value

function parseCommandTokens(command) {
  const tokens = []
  let i = 0
  const text = command.trim().replace(/^&\s+/, '')
  while (i < text.length) {
    while (i < text.length && /\s/.test(text[i])) i++
    if (i >= text.length) break
    let token = ''
    while (i < text.length && !/\s/.test(text[i])) {
      if (text[i] === "'") {
        i++
        while (i < text.length) {
          if (text[i] === "'") {
            if (text[i + 1] === "'") { token += "'"; i += 2; continue }
            i++
            break
          }
          token += text[i++]
        }
      } else if (text[i] === '\\' && text[i + 1] === "'") {
        token += "'"
        i += 2
      } else {
        token += text[i++]
      }
    }
    tokens.push(token)
  }
  return tokens
}

function isOwnHook(hook, file, client) {
  if (!isObject(hook) || hook.type !== 'command' || typeof hook.command !== 'string') return false
  const tokens = Array.isArray(hook.args) ? [hook.command, ...hook.args] : parseCommandTokens(hook.command)
  if (tokens.some(token => typeof token !== 'string')) return false
  if (tokens.at(-1) === client) tokens.pop()
  if (tokens.length !== 3 && !(tokens.length === 4 && tokens[1] === '--no-warnings')) return false
  const [script, target] = tokens.slice(-2)
  return normTarget(script) === normTarget(entry) && normTarget(target) === normTarget(file)
}

function mentionsSessionStart(hook) {
  if (!isObject(hook)) return false
  if (typeof hook.command === 'string' && scriptPattern.test(hook.command)) return true
  if (Array.isArray(hook.args) && hook.args.some(arg => typeof arg === 'string' && scriptPattern.test(arg))) return true
  return false
}

function ensureLocal(path) {
  check(localPath(path), '需要本机配置目录', 409)
  let parent = path
  while (!lstatSync(parent, { throwIfNoEntry: false })) {
    check(dirname(parent) !== parent, '配置目录不可用', 409)
    parent = dirname(parent)
  }
  check(localStat(parent), '配置目录包含链接，请手动检查', 409)
}

function readConfig(path) {
  const info = lstatSync(path, { throwIfNoEntry: false })
  if (!info) return null
  check(info.isFile() && info.nlink === 1 && info.size < 2097152, '配置文件类型或大小异常', 409)
  return readFileSync(path, 'utf8')
}

function saveConfig(path, previous, value) {
  const parent = dirname(path)
  mkdirSync(parent, { recursive: true, mode: 0o700 })
  ensureLocal(parent)
  const temp = path + '.' + randomUUID() + '.tmp'
  try {
    writeFileSync(temp, JSON.stringify(value, null, 2) + '\n', { mode: 0o600, flag: 'wx', flush: true })
    ensureLocal(path)
    check(readConfig(path) === previous, conflict, 409)
    renameSync(temp, path)
  } finally {
    if (lstatSync(temp, { throwIfNoEntry: false })) unlinkSync(temp)
  }
}

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)
function configureHook(path, client, file, action) {
  ensureLocal(path)
  const previous = readConfig(path)
  let config
  try { config = previous === null ? {} : JSON.parse(previous.replace(/^\uFEFF/, '')) }
  catch { check(false, '现有配置无法按标准 JSON 解析，已保留原文件', 409) }
  check(isObject(config) && (config.hooks === undefined || isObject(config.hooks)), '现有 hooks 配置格式不兼容', 409)
  const groups = config.hooks?.SessionStart === undefined ? [] : config.hooks.SessionStart
  check(Array.isArray(groups) && groups.every(g => Array.isArray(g?.hooks)), '会话启动配置格式不兼容', 409)
  const own = { hooks: [handler(client, file)] }
  const exact = []
  const legacy = []
  const others = []
  for (const group of groups) {
    if (isDeepStrictEqual(group, own)) exact.push(group)
    else if (group.hooks.length === 1 && isOwnHook(group.hooks[0], file, client)) legacy.push(group)
    else others.push(group)
  }
  const installed = exact.length > 0 || legacy.length > 0
  const outdated = legacy.length > 0 || exact.length > 1
  const foreign = others.some(group => group.hooks.some(mentionsSessionStart))
  if (action === 'status') return { installed, foreign, ...(outdated ? { outdated: true } : {}) }
  if (action === 'enable') check(!foreign, '已有另一份 Memory Hub 接入，请先在原应用中关闭', 409)
  if (action === 'enable' && exact.length === 1 && legacy.length === 0) return { installed: true, foreign }
  if (action === 'disable' && !installed) return { installed: false, foreign }
  if (action === 'enable') others.push(own)
  config.hooks ??= {}
  if (others.length) config.hooks.SessionStart = others
  else delete config.hooks.SessionStart
  if (!Object.keys(config.hooks).length) delete config.hooks
  saveConfig(path, previous, config)
  return { installed: action === 'enable', foreign }
}

function isOwnAlmaPlugin(path) {
  const names = readdirSync(path)
  if (names.length !== almaNames.length || !almaNames.every(name => names.includes(name))) return null
  const current = Object.fromEntries(almaNames.map(name => [name, readConfig(join(path, name))]))
  try {
    const manifest = JSON.parse(current['manifest.json'])
    const pkg = JSON.parse(current['package.json'])
    const own = isObject(manifest) && manifest.id === almaId && manifest.author?.name === 'Memory Hub' &&
      manifest.main === 'main.js' && isObject(pkg) && pkg.type === 'module' &&
      typeof current['main.js'] === 'string' && current['main.js'].includes('chat.message.willSend') &&
      current['main.js'].includes('/api/agents/context')
    return own ? current : null
  } catch {
    return null
  }
}

function removePluginDir(dir) {
  if (!lstatSync(dir, { throwIfNoEntry: false })) return
  for (const name of almaNames) {
    const file = join(dir, name)
    if (lstatSync(file, { throwIfNoEntry: false })) unlinkSync(file)
  }
  rmdirSync(dir)
}

function configureAlma(path, port, action) {
  ensureLocal(path)
  check(Number.isInteger(port) && port > 0 && port <= 65535, '当前服务端口不可用，无法配置 Alma 插件', 409)
  const source = readFileSync(new URL('./alma.mjs', import.meta.url), 'utf8')
  check(source.includes('127.0.0.1:4177'), 'Alma 插件模板缺少本地端口占位符', 500)
  const files = {
    'manifest.json': JSON.stringify({
      id: almaId, name: 'Memory Hub', version: '1.0.0', type: 'transform',
      description: '在每个新对话首条消息中带入本机已生效的共享记忆。',
      author: { name: 'Memory Hub' }, engines: { alma: '>=0.1.0' },
      main: 'main.js', activationEvents: ['onStartup']
    }, null, 2),
    'package.json': '{"type":"module"}',
    'main.js': source.replace('127.0.0.1:4177', '127.0.0.1:' + port)
  }
  const present = lstatSync(path, { throwIfNoEntry: false })
  let current = null
  let exact = false
  if (present) {
    check(present.isDirectory(), '已有同名插件或内容异常，请检查 Alma 插件目录', 409)
    current = isOwnAlmaPlugin(path)
    check(current, '已有同名插件或内容被修改，请检查 Alma 插件目录', 409)
    exact = almaNames.every(name => current[name] === files[name])
  }
  if (action === 'status') return { installed: Boolean(present), ...(present && !exact ? { outdated: true } : {}) }
  if (action === 'enable' && present && exact) return { installed: true }
  if (action === 'disable' && !present) return { installed: false }

  // Only publish a complete plugin, and remove only the exact files checked above.
  const parent = dirname(path)
  const temp = join(parent, '.memory-hub-' + randomUUID())
  const backup = present ? join(parent, '.memory-hub-old-' + randomUUID()) : null
  mkdirSync(parent, { recursive: true, mode: 0o700 })
  ensureLocal(parent)
  let published = false
  function moveExisting() {
    check(isDeepStrictEqual(isOwnAlmaPlugin(path), current), conflict, 409)
    renameSync(path, backup)
  }
  try {
    if (action === 'enable') {
      mkdirSync(temp, { mode: 0o700 })
      for (const [name, value] of Object.entries(files)) {
        writeFileSync(join(temp, name), value, { flag: 'wx', mode: 0o600 })
      }
      if (present) moveExisting()
      try { renameSync(temp, path) }
      catch (err) {
        if (backup && lstatSync(backup, { throwIfNoEntry: false })) renameSync(backup, path)
        throw err
      }
    } else {
      moveExisting()
    }
    published = true
  } finally {
    removePluginDir(temp)
    if (published && backup) {
      removePluginDir(backup)
    }
  }
  return { installed: action === 'enable' }
}

export function registerAgents({ get, post, db, home, refresh }) {
  const paths = locations(home)
  const file = db.location()
  const readKey = client => 'agent-last-read:' + client
  const lastRead = db.prepare('SELECT value_json,updated_at FROM sync_settings WHERE key=?')
  const record = db.prepare('INSERT OR REPLACE INTO sync_settings(key,value_json,updated_at) VALUES(?,?,?)')
  function observe(client, count) {
    // Keep only local, per-client activity. Don't store task text, paths or project IDs.
    record.run(readKey(client), String(count), new Date().toISOString())
  }
  function configure(client, port, action) {
    const target = paths[client]
    check(file && localPath(file), '自动读取需要本机文件数据库', 409)
    if (client === 'alma') return configureAlma(target, port, action)
    return configureHook(target, client, file, action)
  }
  get('/agents', req => Object.keys(paths).map(client => {
    try {
      const config = configure(client, req.socket.localPort, 'status')
      const last = config.installed && lastRead.get(readKey(client))
      return { client, ...config, lastReadAt:last?.updated_at ?? null, lastReadCount:last ? Number(last.value_json) : null }
    }
    catch (error) { return { client, error: error.publicMessage || '无法读取配置，请检查文件权限' } }
  }))
  post('/agents/read', ({body, socket}) => {
    const {client, count} = body
    check(typeof client === 'string' && Object.hasOwn(paths,client) && client !== 'alma', '未知的启动客户端')
    check(Number.isSafeInteger(count) && count >= 0 && count <= 12, '无效的读取数量')
    if (configure(client, socket.localPort, 'status').installed) observe(client, count)
    return { ok:true }
  })
  post('/agents', req => {
    const { client, action, confirm } = req.body
    check(req.headers.origin === 'http://' + req.headers.host && confirm === true, '请在本机界面确认接入', 403)
    check(typeof client === 'string' && Object.hasOwn(paths, client) && ['enable','disable'].includes(action))
    try {
      const before = configure(client, req.socket.localPort, 'status')
      const config = configure(client, req.socket.localPort, action)
      if (before.installed !== config.installed || before.outdated) {
        db.prepare('DELETE FROM sync_settings WHERE key=?').run(readKey(client))
      }
      if (config.installed) registerRefreshPort(db,req.socket.localPort)
      return { client, ...config }
    }
    catch (error) {
      if (error.publicMessage) throw error
      check(false, '无法保存客户端设置，请检查配置目录权限', 409)
    }
  })
  post('/agents/context', async ({ body, socket }) => {
    check(typeof body.cwd === 'string' && body.cwd.length <= 4096)
    const masked = body.cwd.includes('[REDACTED]') || redact(body.cwd) !== body.cwd
    try { await refresh?.() } catch { /* Show the last committed snapshot if the scan fails. */ }
    const result = sharedContext(db, body.cwd)
    if (body.client === 'alma' && socket) {
      try {
        if (configure('alma', socket.localPort, 'status').installed) observe('alma', result.memories.length)
      } catch { /* Activity reporting must not block delivery to the plugin. */ }
    }
    return { ...result, masked }
  })
}
