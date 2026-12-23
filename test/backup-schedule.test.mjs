import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { createConnection } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import { createBackups, startBackupScheduler } from '../server/backup.mjs'
import { openDb } from '../server/db.js'

const hour = 3_600_000
const exec = promisify(execFile)
const project = resolve(import.meta.dirname, '..')
const entry = join(project, 'server', 'index.mjs')
const runner = join(project, 'scripts', 'backup-tick.mjs')
const plan = (enabled, intervalHours = 1, keep = 14) => ({ enabled, intervalHours, keep })

function sandbox(t) {
  const directory = mkdtempSync(join(tmpdir(), 'memory-hub-schedule-'))
  const filename = join(directory, '测试计划 library.db')
  const children = []
  function child(args) {
    const processChild = spawn(process.execPath, args, {
      cwd: project, env: { ...process.env, MEMORY_HUB_DB: filename, PORT: '0' }, windowsHide: true
    })
    const ended = once(processChild, 'exit')
    let stdout = '', stderr = ''
    processChild.stdout.setEncoding('utf8').on('data', value => { stdout += value })
    processChild.stderr.setEncoding('utf8').on('data', value => { stderr += value })
    const handle = { processChild, ended, stdout: () => stdout, stderr: () => stderr }
    children.push(handle)
    return handle
  }
  t.after(async () => {
    for (const { processChild, ended } of children) {
      if (processChild.exitCode == null && processChild.signalCode == null) processChild.kill()
      await ended
    }
    rmSync(directory, { recursive: true, force: true })
  })
  return { filename, child }
}

async function eventually(read, label) {
  const until = Date.now() + 10_000
  do {
    const outcome = await read()
    if (outcome) return outcome
    await delay(20)
  } while (Date.now() < until)
  assert.fail(label)
}

async function due(filename, clock = () => Date.now() - 10 * hour) {
  const db = openDb(filename)
  try { await createBackups(db, { clock }).setPlan(plan(true)) }
  finally { db.close() }
}

async function get(port) {
  const response = await fetch(`http://127.0.0.1:${port}/api/backups`)
  assert.equal(response.status, 200)
  return response.json()
}

test('计划校验、四种频率，以及无页面连接时到期、暂停和唤醒补跑', async t => {
  const { filename } = sandbox(t)
  const db = openDb(filename)
  let now = Date.now()
  const backups = createBackups(db, { clock: () => now })
  const errors = []
  let stop
  try {
    for (const invalid of [plan('true'), plan(true, 2), plan(true, 1, 0), plan(true, 1, 101), plan(true, 1, 2.5)]) {
      await assert.rejects(backups.setPlan(invalid), /计划开关、频率或保留份数无效/)
    }
    for (const frequency of [1, 6, 24, 168]) {
      await backups.setPlan(plan(true, frequency, 100))
      const status = await backups.status()
      assert.equal(status.nextAt, new Date(now + frequency * hour).toISOString())
      assert.equal(status.keep, 100)
    }
    await backups.setPlan(plan(true, 1))
    const scheduledAt = Date.parse((await backups.status()).nextAt)
    now += hour / 2
    assert.equal((await backups.setPlan(plan(true, 1, 10))).nextAt, new Date(scheduledAt).toISOString())
    stop = startBackupScheduler(backups, { interval: 15, report: error => errors.push(error) })
    now = scheduledAt
    const scheduled = await eventually(async () => (await backups.status()).history[0], '后台轮询未执行到期备份')
    assert.equal(scheduled.kind, 'scheduled')
    await stop()

    await backups.setPlan(plan(false))
    assert.equal((await backups.status()).nextAt, null)
    now += 2 * hour
    stop = startBackupScheduler(backups, { interval: 15, report: error => errors.push(error) })
    await delay(75)
    assert.equal((await backups.status()).history.length, 1)
    await stop()

    await backups.setPlan(plan(true))
    stop = startBackupScheduler(backups, { interval: 15, report: error => errors.push(error) })
    now += 8 * hour
    const resumed = await eventually(async () => {
      const state = await backups.status()
      return state.history.length === 2 && state
    }, '唤醒模拟未补跑')
    assert.deepEqual(resumed.history.map(row => row.kind), ['catchup', 'scheduled'])
    assert.equal(resumed.nextAt, new Date(now + hour).toISOString())
    assert.deepEqual(errors, [])
  } finally {
    await stop?.()
    db.close()
  }
})

const boundedShutdown = String.raw`
import { Server } from 'node:http'
import { pathToFileURL } from 'node:url'
const emit = Server.prototype.emit
Server.prototype.emit = function (event, ...args) {
  if (event === 'request' && args[0].headers['x-test-hold']) console.log('request-incomplete')
  return emit.call(this, event, ...args)
}
const closeAll = Server.prototype.closeAllConnections
Server.prototype.closeAllConnections = function () {
  console.log('connections-closed')
  return closeAll.call(this)
}
const timeout = globalThis.setTimeout
// Exercise the real HTTP shutdown paths without waiting 35 seconds per run.
globalThis.setTimeout = (fn, ms, ...args) => timeout(fn, ms === 30_000 ? 100 : ms === 35_000 ? 2000 : ms, ...args)
process.stdin.setEncoding('utf8').once('data', () => {
  process.stdin.destroy()
  process.emit('SIGINT')
})
await import(pathToFileURL(process.argv[1]))
`

test('真实服务在无浏览器时重启补跑一次，收到退出信号后有界关闭剩余连接', async t => {
  const { filename, child } = sandbox(t)
  await due(filename)
  const service = child([entry])
  const port = await eventually(() => {
    assert.equal(service.processChild.exitCode, null, service.stderr())
    return Number(service.stdout().match(/Memory Hub http:\/\/127\.0\.0\.1:(\d+)/)?.[1])
  }, '临时端口未启动')
  assert.notEqual(port, 4177)

  const db = openDb(filename)
  try {
    const backups = createBackups(db)
    const found = await eventually(async () => {
      const state = await backups.status()
      return state.history.length && state
    }, '无 HTTP 连接时未补跑')
    assert.equal(found.history[0].kind, 'catchup')
    assert.equal(found.history[0].status, 'ok')
    const fromApi = await get(port)
    assert.deepEqual(fromApi.history, found.history)
    assert.ok(Date.parse(fromApi.nextAt) > Date.now())
  } finally { db.close() }

  service.processChild.kill()
  await service.ended
  const restarted = child(['--input-type=module', '-e', boundedShutdown, entry])
  const nextPort = await eventually(() => Number(restarted.stdout().match(/Memory Hub http:\/\/127\.0\.0\.1:(\d+)/)?.[1]), '第二次重启未就绪')
  const after = await get(nextPort)
  assert.equal(after.history.length, 1)
  assert.equal(after.history[0].kind, 'catchup')

  const socket = createConnection({ port: nextPort, host: '127.0.0.1' })
  try {
    await once(socket, 'connect')
    socket.resume()
    socket.write(`POST /api/backups/run HTTP/1.1\r\nHost: 127.0.0.1:${nextPort}\r\nX-Test-Hold: yes\r\nContent-Type: application/json\r\nContent-Length: 10\r\n\r\n{`)
    await eventually(() => restarted.stdout().includes('request-incomplete'), '未建立半开 HTTP 请求')
    restarted.processChild.stdin.end('shutdown')
    await eventually(() => restarted.processChild.exitCode !== null, '服务未在有界退出路径结束')
    assert.equal(restarted.processChild.exitCode, 0, restarted.stderr())
    assert.match(restarted.stdout(), /connections-closed/)
  } finally { socket.destroy() }
})

const stoppedWorker = String.raw`
import { DatabaseSync } from 'node:sqlite'
import { mkdirSync, writeFileSync, lstatSync } from 'node:fs'
import { join } from 'node:path'
const [, directory, id] = process.argv
const lock = new DatabaseSync(join(directory, 'run.lock'))
lock.exec('PRAGMA journal_mode=DELETE; BEGIN IMMEDIATE')
const catalog = new DatabaseSync(join(directory, 'catalog.sqlite'))
const folder = join(directory, 'snapshots', id)
mkdirSync(folder, { recursive: true })
const path = join(folder, 'memory-hub.db')
writeFileSync(path, 'unpublished interrupted candidate')
const file = lstatSync(path, { bigint: true })
const identity = [file.dev, file.ino, file.birthtimeNs].join(':')
catalog.prepare("INSERT INTO backup_history(id,at,kind,status,file_identity) VALUES (?,?,'catchup','running',?)").run(id, Date.now(), identity)
catalog.close()
console.log('locked')
process.stdin.resume()
`

test('另一个进程持锁时阻止手动和到期备份，崩溃释放锁并保留中断记录，仅一条后台命令补跑', async t => {
  const { filename, child } = sandbox(t)
  await due(filename)
  const db = openDb(filename)
  const backups = createBackups(db)
  const id = 'f9b792db-3a52-41d1-ad62-b03e10512f20'
  try {
    const stopped = child(['--input-type=module', '-e', stoppedWorker, backups.directory, id])
    await eventually(() => {
      assert.equal(stopped.processChild.exitCode, null, stopped.stderr())
      return stopped.stdout().includes('locked')
    }, '测试工作进程没有持锁')
    if (process.platform === 'win32') assert.equal(existsSync(join(backups.directory, 'run.lock-journal')), true)
    const blocked = await backups.status()
    assert.equal(blocked.running, true)
    assert.deepEqual(blocked.history, [])
    await assert.rejects(backups.run(), { statusCode: 409 })
    const tick = () => exec(process.execPath, [runner, '--db', filename], { cwd: project, windowsHide: true, timeout: 10_000 })
    assert.equal((await tick()).stdout, '')
    stopped.processChild.kill()
    await stopped.ended
    const interrupted = await backups.status()
    assert.equal(interrupted.running, false)
    assert.equal(interrupted.history[0].id, id)
    assert.equal(interrupted.history[0].status, 'failed')

    const two = await Promise.all([tick(), tick()])
    assert.equal(two.filter(result => result.stdout.includes('catchup backup')).length, 1)
    const state = await backups.status()
    assert.deepEqual(state.history.map(row => row.status), ['ok', 'failed'])
    assert.match(state.history[1].error, /中断/)
    assert.equal(existsSync(join(backups.directory, 'snapshots', id)), false)
    assert.equal(state.running, false)
    assert.equal((await tick()).stdout, '')
  } finally { db.close() }
})

test('同一服务的并发请求只有一个副本，成功手动备份满足已到期的周期', async t => {
  const { filename } = sandbox(t)
  await due(filename)
  const db = openDb(filename)
  const backups = createBackups(db)
  try {
    const manual = backups.run()
    const visible = backups.status()
    await assert.rejects(backups.run(), { statusCode: 409 })
    assert.equal((await visible).running, true)
    const drained = backups.stop()
    await assert.rejects(backups.run(), { statusCode: 503 })
    await drained
    const afterDrain = await backups.status()
    assert.equal(afterDrain.running, false)
    assert.deepEqual(afterDrain.history.map(row => [row.kind, row.status]), [['manual', 'ok']])
    assert.equal((await manual).kind, 'manual')
    assert.equal(await backups.tick(), null)
  } finally { db.close() }
})