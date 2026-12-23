// Portable desktop launcher. Does not install a startup task or opt into sync.
import { spawn } from 'node:child_process'
import { request } from 'node:http'
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

const root = resolve(import.meta.dirname, '..')
const rawPort = process.env.PORT
const port = rawPort === undefined || rawPort === '' ? 4177 : Number(rawPort)
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('端口无效')
const url = `http://127.0.0.1:${port}/`
const safeVersion = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/
const healthMaxBytes = 64 * 1024
const pageMaxBytes = 256 * 1024
const probeTimeoutMs = 1500
const startupTimeoutMs = 15000

function readManifest() {
  const manifest = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8'))
  if (typeof manifest?.name !== 'string' || !manifest.name ||
      typeof manifest?.version !== 'string' || !safeVersion.test(manifest.version)) {
    throw new Error('package.json 缺少有效的应用名或版本号')
  }
  return { app: manifest.name, version: manifest.version }
}

function show(expected, reused = false) {
  console.log('Memory Hub · ' + url)
  if (reused) console.log(`已复用运行中的 Memory Hub ${expected.version} 实例。`)
  if (['win32', 'darwin'].includes(process.platform) && !process.env.MH_NO_OPEN) {
    const mac = process.platform === 'darwin'
    const child = spawn(
      mac ? '/usr/bin/open' : 'rundll32.exe',
      mac ? [url] : ['url.dll,FileProtocolHandler', url],
      { windowsHide: true, detached: true, stdio: 'ignore' }
    )
    child.on('error', () => console.log('请用浏览器打开上方地址。'))
    child.unref()
  }
}

function httpGet(path, maxBytes) {
  return new Promise(finish => {
    let settled = false
    const done = result => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      finish(result)
    }
    const req = request({
      host: '127.0.0.1',
      port,
      path,
      method: 'GET',
      agent: false,
      headers: {
        Accept: path.startsWith('/api/') ? 'application/json' : 'text/html',
        Connection: 'close'
      }
    }, res => {
      const statusCode = res.statusCode ?? 0
      const contentType = String(res.headers['content-type'] ?? '')
      if (statusCode !== 200) {
        req.destroy()
        done({ statusCode, contentType, body: '', truncated: false })
        return
      }
      const chunks = []
      let size = 0
      res.on('data', chunk => {
        size += chunk.length
        if (size > maxBytes) {
          req.destroy()
          done({ statusCode, contentType, body: '', truncated: true })
          return
        }
        chunks.push(chunk)
      })
      res.on('end', () => done({
        statusCode,
        contentType,
        body: Buffer.concat(chunks).toString('utf8'),
        truncated: false
      }))
      res.on('aborted', () => done({ error: Object.assign(new Error('ABORTED'), { code: 'ECONNRESET' }) }))
      res.on('error', error => done({ error }))
    })
    const timer = setTimeout(() => {
      const timeoutError = Object.assign(new Error('TIMEOUT'), { code: 'TIMEOUT' })
      req.destroy(timeoutError)
      done({ error: timeoutError })
    }, probeTimeoutMs)
    req.on('error', error => done({ error }))
    req.end()
  })
}

async function isMemoryHubPage() {
  const page = await httpGet('/', pageMaxBytes)
  if (page.error?.code === 'ECONNREFUSED') return 'free'
  if (!page.error && !page.truncated && page.statusCode === 200 &&
      /^text\/html(?:;|\s|$)/i.test(page.contentType) &&
      page.body.includes('<title>Memory Hub')) {
    return 'yes'
  }
  return 'no'
}

async function probeService(target) {
  const health = await httpGet('/api/health', healthMaxBytes)
  if (health.error) {
    if (health.error.code === 'ECONNREFUSED') return { state: 'free' }
    return { state: 'other', reason: health.error.code === 'TIMEOUT' ? 'timeout' : 'unresponsive' }
  }
  if (health.truncated) return { state: 'other', reason: 'different_service' }
  if (health.statusCode === 200 && /^application\/json(?:;|\s|$)/i.test(health.contentType)) {
    let data
    try {
      data = JSON.parse(health.body)
    } catch {
      return { state: 'other', reason: 'different_service' }
    }
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      return { state: 'other', reason: 'different_service' }
    }
    if (data.ok === true && data.app === target.app) {
      if (data.version === target.version) {
        const page = await isMemoryHubPage()
        if (page === 'free') return { state: 'free' }
        if (page === 'yes') return { state: 'match', version: data.version }
        return { state: 'other', reason: 'ui_unavailable', runningVersion: data.version }
      }
      if (typeof data.version === 'string' && safeVersion.test(data.version)) {
        return { state: 'version_mismatch', runningVersion: data.version }
      }
      return { state: 'other', reason: 'invalid_version' }
    }
    if (data.ok === true && !Object.hasOwn(data, 'app') && !Object.hasOwn(data, 'version')) {
      const page = await isMemoryHubPage()
      if (page === 'free') return { state: 'free' }
      if (page === 'yes') return { state: 'legacy' }
      return { state: 'other', reason: 'different_service' }
    }
    return { state: 'other', reason: 'different_service' }
  }
  if (health.statusCode === 404) {
    const page = await isMemoryHubPage()
    if (page === 'free') return { state: 'free' }
    if (page === 'yes') return { state: 'legacy' }
    return { state: 'other', reason: 'different_service' }
  }
  return {
    state: 'other',
    reason: health.statusCode >= 300 && health.statusCode < 400 ? 'redirect' : 'different_service'
  }
}

function formatConflict(status, targetVersion) {
  const altPort = port === 65535 ? 4178 : port + 1
  const inspectHint = process.platform === 'win32'
    ? `netstat -ano | findstr ":${port} "`
    : `lsof -nP -iTCP:${port} -sTCP:LISTEN`
  const portHint = process.platform === 'win32'
    ? `CMD 执行 set "PORT=${altPort}" && "Start Memory Hub.cmd"，或 PowerShell 执行 $env:PORT=${altPort}; & ".\\Start Memory Hub.cmd"`
    : `执行 PORT=${altPort} "./Start Memory Hub.command"，源码目录可执行 PORT=${altPort} node scripts/launch.mjs`
  if (status.state === 'legacy') {
    return [
      `端口 127.0.0.1:${port} 当前由旧版 Memory Hub 占用（未返回版本信息，可能与当前 ${targetVersion} 的接口不兼容）。`,
      '已取消启动并跳过打开旧实例。',
      '安全切换方式',
      '1. 找到原启动窗口，按 Ctrl+C 正常停止旧服务后重新运行启动器。',
      `2. 如找不到原窗口，先核对监听端口 ${port} 的进程再停止（${inspectHint}）。`,
      `3. 如需保留旧实例同时启动当前版本，可改用其他端口（${portHint}）。`
    ].join('\n')
  }
  if (status.state === 'version_mismatch') {
    return [
      `端口 127.0.0.1:${port} 当前由 Memory Hub ${status.runningVersion} 占用，与当前待启动版本 ${targetVersion} 不一致。`,
      '已取消启动并跳过打开其他版本实例。',
      '安全切换方式',
      `1. 找到运行 ${status.runningVersion} 的原启动窗口，按 Ctrl+C 正常停止后重新运行启动器。`,
      `2. 如找不到原窗口，先核对监听端口 ${port} 的进程再停止（${inspectHint}）。`,
      `3. 如需同时运行两个版本，可改用其他端口（${portHint}）。`
    ].join('\n')
  }
  if (status.reason === 'ui_unavailable') {
    return [
      `端口 127.0.0.1:${port} 的 Memory Hub ${status.runningVersion} 健康检查正常，但首页界面暂不可用。`,
      '已取消启动并跳过打开该地址。',
      '安全切换方式',
      '1. 在原启动窗口按 Ctrl+C 停止该服务后重新运行启动器。',
      `2. 如找不到原窗口，先核对监听端口 ${port} 的进程再停止（${inspectHint}）。`,
      `3. 或改用其他端口启动当前版本（${portHint}）。`
    ].join('\n')
  }
  return [
    `端口 127.0.0.1:${port} 已被其他程序占用，未返回匹配的 Memory Hub ${targetVersion} 服务。`,
    '已取消启动并跳过打开该地址。',
    '安全切换方式',
    `1. 先核对并正常关闭占用端口 ${port} 的程序（${inspectHint}）。`,
    `2. 或改用其他端口启动当前版本（${portHint}）。`
  ].join('\n')
}

if (!existsSync(resolve(root, 'package.json')) ||
    !existsSync(resolve(root, 'dist/index.html')) ||
    !existsSync(resolve(root, 'node_modules/express/package.json'))) {
  console.error('请完整解压便携包。源码目录需先运行 npm ci 和 npm run build。')
  process.exitCode = 1
} else {
  const expected = readManifest()
  const initial = await probeService(expected)
  if (initial.state === 'match') {
    show(expected, true)
  } else if (initial.state !== 'free') {
    console.error(formatConflict(initial, expected.version))
    process.exitCode = 1
  } else {
    const desktop = process.env.MH_DESKTOP_PARENT === '1'
    const app = spawn(process.execPath, ['server/index.mjs'], {
      cwd: root,
      env: { ...process.env, PORT: String(port) },
      stdio: desktop ? ['pipe', 'inherit', 'inherit'] : 'inherit'
    })
    let ready = false
    let stopped = false
    let exited = null
    let spawnFailed = false
    app.once('error', error => {
      spawnFailed = true
      console.error(`无法启动 Memory Hub 服务（${error.message}）。`)
      process.exitCode = 1
    })
    app.once('exit', (code, signal) => {
      exited = { code, signal }
      if (ready || stopped) process.exitCode = signal === 'SIGINT' ? 0 : (code ?? 1)
    })
    const stop = () => {
      stopped = true
      if (app.exitCode !== null || spawnFailed) return
      if (desktop) app.stdin.end()
      else app.kill()
    }
    if (desktop) {
      app.stdin.on('error', () => {})
      process.stdin.once('end', stop).resume()
      app.once('exit', () => process.stdin.pause())
    }
    process.once('SIGINT', stop)
    process.once('SIGTERM', stop)
    const deadline = Date.now() + startupTimeoutMs
    while (Date.now() < deadline && !exited && !stopped && !spawnFailed) {
      const status = await probeService(expected)
      if (stopped || exited || spawnFailed) break
      if (status.state === 'match') {
        ready = true
        show(expected, false)
        console.log('保持此窗口打开即可使用，按 Ctrl+C 停止服务。')
        break
      }
      await delay(125)
    }
    if (!ready && !stopped && !spawnFailed) {
      if (exited) {
        const afterExit = await probeService(expected)
        if (afterExit.state === 'match') {
          show(expected, true)
          process.exitCode = 0
        } else if (afterExit.state !== 'free') {
          console.error(formatConflict(afterExit, expected.version))
          process.exitCode = 1
        } else {
          process.exitCode = exited.signal === 'SIGINT' ? 0 : (exited.code ?? 1)
        }
      } else {
        console.error(`等待 Memory Hub ${expected.version} 启动超时（${url}），请检查本机输出或按 Ctrl+C 停止后重试。`)
      }
    } else if (exited && (ready || stopped)) {
      process.exitCode = exited.signal === 'SIGINT' ? 0 : (exited.code ?? 1)
    }
  }
}
