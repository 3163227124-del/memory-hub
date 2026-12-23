import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { createServer as createTcpServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createApp } from '../server/app.js'

const root = resolve(import.meta.dirname, '..')
const launcherPath = join(root, 'scripts', 'launch.mjs')
const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
const indexHtml = '<!doctype html><html><head><title>Memory Hub · 测试</title></head><body></body></html>'
const otherVersion = manifest.version === '0.2.0' ? '0.1.0' : '0.2.0'

function cleanEnv(extra = {}) {
  return {
    ...process.env,
    MH_NO_OPEN: '1',
    HTTP_PROXY: 'http://127.0.0.1:1',
    http_proxy: 'http://127.0.0.1:1',
    ...extra
  }
}

async function listenHttp(t, handler) {
  const server = createServer(handler)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => new Promise(resolveClose => {
    server.closeAllConnections?.()
    server.close(() => resolveClose())
  }))
  return { server, port: server.address().port }
}

async function reserveFreePort() {
  const server = createTcpServer()
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const { port } = server.address()
  await new Promise(resolveClose => server.close(resolveClose))
  return port
}

function runLauncher(port, extraEnv = {}) {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(process.execPath, [launcherPath], {
      cwd: root,
      env: cleanEnv({ PORT: String(port), ...extraEnv }),
      stdio: ['ignore', 'pipe', 'pipe']
    })
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', chunk => { stdout += chunk })
    child.stderr.on('data', chunk => { stderr += chunk })
    child.once('error', rejectRun)
    child.once('exit', (code, signal) => resolveRun({ code, signal, stdout, stderr }))
  })
}

function stopTree(child) {
  if (!child || child.exitCode !== null) return Promise.resolve()
  return new Promise(resolveStop => {
    child.once('exit', () => resolveStop())
    if (process.platform === 'win32') {
      spawnSync('taskkill.exe', ['/T', '/F', '/PID', String(child.pid)], { stdio: 'ignore' })
    } else {
      child.kill('SIGTERM')
    }
  })
}

function assertSwitchHint(stderr, port) {
  assert.match(stderr, new RegExp(String(port)))
  assert.match(stderr, /PORT=/)
  assert.match(stderr, process.platform === 'win32' ? /netstat -ano/ : /lsof -nP/)
}

test('GET /api/health returns package identity and stays loopback-guarded', async t => {
  const app = createApp({ filename: ':memory:' })
  t.after(() => app.locals.db.close())
  const { port } = await listenHttp(t, app)
  const ok = await fetch(`http://127.0.0.1:${port}/api/health`)
  assert.equal(ok.status, 200)
  assert.deepEqual(await ok.json(), { ok: true, app: manifest.name, version: manifest.version })
  const badHost = await fetch(`http://127.0.0.1:${port}/api/health`, {
    headers: { 'Sec-Fetch-Site': 'cross-site' }
  })
  assert.equal(badHost.status, 403)
})

test('launcher reuses a running instance with matching app and version', async t => {
  const app = createApp({ filename: ':memory:' })
  t.after(() => app.locals.db.close())
  app.get('/', (_req, res) => res.type('html').send(indexHtml))
  const { port } = await listenHttp(t, app)
  const result = await runLauncher(port)
  assert.equal(result.code, 0, result.stderr)
  assert.match(result.stdout, new RegExp(`Memory Hub · http://127\\.0\\.0\\.1:${port}/`))
  assert.match(result.stdout, new RegExp(`已复用运行中的 Memory Hub ${manifest.version.replaceAll('.', '\\.')}`))
  assert.equal(result.stderr, '')
})

test('launcher rejects version mismatch and prints safe switch steps', async t => {
  const { port } = await listenHttp(t, (req, res) => {
    if (req.url === '/api/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ok: true, app: manifest.name, version: otherVersion }))
      return
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
    res.end(indexHtml)
  })
  const result = await runLauncher(port)
  assert.equal(result.code, 1)
  assert.match(result.stderr, new RegExp(otherVersion.replaceAll('.', '\\.')))
  assert.match(result.stderr, new RegExp(manifest.version.replaceAll('.', '\\.')))
  assert.match(result.stderr, /Ctrl\+C/)
  assertSwitchHint(result.stderr, port)
})

test('launcher rejects legacy Memory Hub without version field even with new HTML', async t => {
  const { port } = await listenHttp(t, (req, res) => {
    if (req.url === '/api/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ok: true }))
      return
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
    res.end(indexHtml)
  })
  const result = await runLauncher(port)
  assert.equal(result.code, 1)
  assert.match(result.stderr, /旧版 Memory Hub/)
  assert.match(result.stderr, /Ctrl\+C/)
  assertSwitchHint(result.stderr, port)
})

test('launcher rejects legacy Memory Hub returning 404 on /api/health', async t => {
  const { port } = await listenHttp(t, (req, res) => {
    if (req.url === '/api/health') {
      res.writeHead(404, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: '接口不存在' }))
      return
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
    res.end(indexHtml)
  })
  const result = await runLauncher(port)
  assert.equal(result.code, 1)
  assert.match(result.stderr, /旧版 Memory Hub/)
  assertSwitchHint(result.stderr, port)
})

test('launcher rejects other HTTP apps, redirects, ANSI versions, oversized replies, missing UI, and raw TCP', async t => {
  let trapHit = false
  const trap = await listenHttp(t, (_req, res) => {
    trapHit = true
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ ok: true, app: manifest.name, version: manifest.version }))
  })
  const cases = [
    (req, res) => {
      if (req.url === '/api/health') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ok: true }))
        return
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
      res.end('<html><head><title>Other App</title></head></html>')
    },
    (req, res) => {
      if (req.url === '/api/health') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ok: true, app: 'other-app', version: manifest.version }))
        return
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
      res.end(indexHtml)
    },
    (_req, res) => {
      res.writeHead(302, { Location: `http://127.0.0.1:${trap.port}/api/health` })
      res.end()
    },
    (_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ok: true, app: manifest.name, version: '0.1.0\u001b[31mBAD' }))
    },
    (_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(' '.repeat(70 * 1024) + JSON.stringify({ ok: true, app: manifest.name, version: manifest.version }))
    },
    (req, res) => {
      if (req.url === '/api/health') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ok: true, app: manifest.name, version: manifest.version }))
        return
      }
      res.writeHead(503, { 'Content-Type': 'text/plain; charset=utf-8' })
      res.end('unavailable')
    }
  ]
  for (const [index, handler] of cases.entries()) {
    const { port } = await listenHttp(t, handler)
    const result = await runLauncher(port)
    assert.equal(result.code, 1)
    assert.ok(!result.stderr.includes('\u001b'))
    if (index === 5) assert.match(result.stderr, /首页界面暂不可用/)
    else assert.match(result.stderr, /其他程序占用/)
    assertSwitchHint(result.stderr, port)
  }
  assert.equal(trapHit, false)

  const sockets = new Set()
  const tcp = createTcpServer(socket => {
    sockets.add(socket)
    socket.on('error', () => {})
    socket.on('close', () => sockets.delete(socket))
    socket.resume()
    socket.end('NOT HTTP\r\n')
  })
  tcp.listen(0, '127.0.0.1')
  await once(tcp, 'listening')
  t.after(() => new Promise(resolveClose => {
    for (const socket of sockets) socket.destroy()
    tcp.close(() => resolveClose())
  }))
  const tcpResult = await runLauncher(tcp.address().port)
  assert.equal(tcpResult.code, 1)
  assert.match(tcpResult.stderr, /其他程序占用/)
  assertSwitchHint(tcpResult.stderr, tcp.address().port)
})

test('launcher starts on a free custom PORT with isolated storage and reuses on second run', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'mh-launcher-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const port = await reserveFreePort()
  const env = cleanEnv({
    PORT: String(port),
    MEMORY_HUB_DB: join(dir, 'memory-hub.db'),
    HOME: dir,
    USERPROFILE: dir
  })
  const first = spawn(process.execPath, [launcherPath], {
    cwd: root,
    env,
    stdio: ['ignore', 'pipe', 'pipe']
  })
  t.after(() => stopTree(first))
  let stdout = ''
  let stderr = ''
  first.stdout.setEncoding('utf8')
  first.stderr.setEncoding('utf8')
  await new Promise((resolveReady, rejectReady) => {
    const timer = setTimeout(() => rejectReady(new Error(`startup timeout: ${stdout}\n${stderr}`)), 12000)
    first.stdout.on('data', chunk => {
      stdout += chunk
      if (stdout.includes('保持此窗口打开即可使用')) {
        clearTimeout(timer)
        resolveReady()
      }
    })
    first.stderr.on('data', chunk => { stderr += chunk })
    first.once('exit', code => {
      clearTimeout(timer)
      rejectReady(new Error(`launcher exited early (${code}): ${stdout}\n${stderr}`))
    })
  })
  const health = await fetch(`http://127.0.0.1:${port}/api/health`)
  assert.equal(health.status, 200)
  assert.deepEqual(await health.json(), { ok: true, app: manifest.name, version: manifest.version })
  const second = await runLauncher(port)
  assert.equal(second.code, 0, second.stderr)
  assert.match(second.stdout, new RegExp(`已复用运行中的 Memory Hub ${manifest.version.replaceAll('.', '\\.')}`))
  await stopTree(first)
})

test('launcher rejects invalid PORT values', async () => {
  for (const badPort of ['0', '70000', 'abc', '4177.5']) {
    const result = await runLauncher(badPort)
    assert.notEqual(result.code, 0)
    assert.match(result.stderr, /端口无效/)
  }
})
