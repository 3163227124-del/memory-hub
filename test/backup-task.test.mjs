import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { EventEmitter, once } from 'node:events'
import { existsSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve, win32 } from 'node:path'
import { promisify } from 'node:util'
import { createApp } from '../server/app.js'
import { taskPolicy, taskProgram } from '../server/backup-task.mjs'
import { createWindowsBackupTools } from '../server/backup-windows.mjs'

const exec = promisify(execFile)
const isWindows = process.platform === 'win32'
const powershell = isWindows ? win32.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe') : ''

const fakeScheduler = String.raw`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$program = [ScriptBlock]::Create($env:MEMORY_HUB_TASK_TEST_PROGRAM)
$definitionFunction = $program.Ast.Find({ param($node) $node -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq 'New-MhTask' }, $true)
. ([ScriptBlock]::Create($definitionFunction.Extent.Text))

$sid = 'S-1-5-21-111-222-333-1001'
$request = [pscustomobject]@{action='query'; marker='fixture marker'; executable='C:\Portable Hub\runtime\node.exe'; arguments='"C:\Portable Hub\scripts\backup-tick.mjs" --db "C:\Hub Data\memory-hub.db"'; workingDirectory='C:\Portable Hub'}
$script:definition = [pscustomobject]@{
  RegistrationInfo=[pscustomobject]@{Description=''}
  Principal=[pscustomobject]@{Id=''; UserId=''; LogonType=0; RunLevel=1; GroupId=''}
  Settings=[pscustomobject]@{Enabled=$false; StartWhenAvailable=$false; DisallowStartIfOnBatteries=$true; StopIfGoingOnBatteries=$true; MultipleInstances=0}
  Triggers=[pscustomobject]@{Entries=[Collections.ArrayList]::new()}
  Actions=[pscustomobject]@{Context=''; Entries=[Collections.ArrayList]::new()}
}
$definition.Triggers | Add-Member ScriptMethod Create {
  param($type)
  $trigger = [pscustomobject]@{Type=$type; Enabled=$false; StartBoundary=''; EndBoundary=''; UserId=''; Repetition=[pscustomobject]@{Interval=''; Duration=''}}
  $null = $this.Entries.Add($trigger)
  return $trigger
}
$definition.Actions | Add-Member ScriptMethod Create {
  param($type)
  $action = [pscustomobject]@{Type=$type; Path=''; Arguments=''; WorkingDirectory=''}
  $null = $this.Entries.Add($action)
  return $action
}
foreach ($collection in @($definition.Triggers, $definition.Actions)) {
  $collection | Add-Member ScriptProperty Count { $this.Entries.Count }
  $collection | Add-Member ScriptMethod Item { param($index) $this.Entries[$index - 1] }
}
$service = [pscustomobject]@{}
$service | Add-Member ScriptMethod NewTask { param($flags) return $script:definition }
$folder = [pscustomobject]@{}
$folder | Add-Member ScriptMethod RegisterTaskDefinition {
  param($name, $definition, $flags, $user, $password, $logon, $security)
  $script:registration = @{name=$name; flags=$flags; user=$user; password=$password; logon=$logon; security=$security}
}
New-MhTask 'fixture task' $request $sid
$registration['definition'] = $definition

. ([ScriptBlock]::Create($env:MEMORY_HUB_TASK_TEST_POLICY))
$script:current = $null
$script:creates = 0
$script:deletes = 0
$script:blockedCreate = $false
function Find-MhTask($name) { return $script:current }
function New-MhTask($name, $spec, $user) {
  if ($script:blockedCreate) { return }
  $script:creates++
  $script:current = [pscustomobject]@{Definition=$script:definition; Enabled=$true; Owner=$user}
  $script:current | Add-Member ScriptMethod GetSecurityDescriptor { param($flags) return "O:$($this.Owner)" }
}
function Remove-MhTask($name) { $script:deletes++; $script:current = $null }
function Act($action) {
  $request.action = $action
  return (Invoke-MhTask $request $sid 'fixture task')
}
$states = [Collections.ArrayList]::new()
foreach ($action in @('query','install','query','install','disable','query','enable')) { $null = $states.Add((Act $action)) }
$current.Owner = 'S-1-5-21-111-222-333-1002'
foreach ($action in @('remove','install','disable','enable')) { $null = $states.Add((Act $action)) }
$foreignStayedEnabled = $current.Enabled
$current.Owner = $sid
$definition.Principal.RunLevel = 1
$null = $states.Add((Act 'remove'))
$definition.Principal.RunLevel = 0
$definition.Actions.Item(1).Arguments += ' --changed'
$null = $states.Add((Act 'remove'))
$definition.Actions.Item(1).Arguments = $request.arguments
$definition.Triggers.Item(1).Repetition.Interval = 'PT1H'
$null = $states.Add((Act 'disable'))
$definition.Triggers.Item(1).Repetition.Interval = 'PT5M'
foreach ($action in @('remove','remove','enable')) { $null = $states.Add((Act $action)) }
$script:blockedCreate = $true
$null = $states.Add((Act 'install'))
@{registration=$registration; states=$states; creates=$creates; deletes=$deletes; foreignStayedEnabled=$foreignStayedEnabled} | ConvertTo-Json -Depth 10 -Compress
`

test('Windows PowerShell 验证任务定义和真实归属策略，替身隔离全部系统调用', { skip: !isWindows }, async () => {
  const { stdout } = await exec(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand',
    Buffer.from(fakeScheduler, 'utf16le').toString('base64')], {
    env: { ...process.env, MEMORY_HUB_TASK_TEST_PROGRAM: taskProgram, MEMORY_HUB_TASK_TEST_POLICY: taskPolicy },
    timeout: 10_000, windowsHide: true
  })
  const result = JSON.parse(stdout)
  const { definition, ...registration } = result.registration
  const sid = 'S-1-5-21-111-222-333-1001'
  assert.deepEqual(registration, { name: 'fixture task', flags: 2, logon: 3, user: sid, password: null, security: null })
  assert.equal(definition.Principal.RunLevel, 0)
  assert.equal(definition.Principal.LogonType, 3)
  assert.equal(definition.Settings.StartWhenAvailable, true)
  assert.equal(definition.Settings.MultipleInstances, 2)
  assert.deepEqual(definition.Triggers.Entries.map(trigger => trigger.Type), [1, 9])
  assert.match(definition.Triggers.Entries[0].StartBoundary, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/)
  assert.equal(definition.Triggers.Entries[0].Repetition.Interval, 'PT5M')
  assert.equal(definition.Triggers.Entries[0].Repetition.Duration, '')
  assert.equal(definition.Triggers.Entries[1].UserId, sid)
  assert.deepEqual(definition.Actions.Entries, [{ Type: 0, Path: 'C:\\Portable Hub\\runtime\\node.exe',
    Arguments: '"C:\\Portable Hub\\scripts\\backup-tick.mjs" --db "C:\\Hub Data\\memory-hub.db"', WorkingDirectory: 'C:\\Portable Hub' }])
  assert.deepEqual(result.states.map(({ status, reason }) => [status, reason]), [
    ['missing', 'ok'], ['enabled', 'ok'], ['enabled', 'ok'], ['enabled', 'exists'], ['disabled', 'ok'],
    ['disabled', 'ok'], ['enabled', 'ok'], ...Array.from({ length: 7 }, () => ['unknown', 'foreign']),
    ['missing', 'ok'], ['missing', 'absent'], ['missing', 'absent'], ['unknown', 'unconfirmed']
  ])
  assert.equal(result.creates, 1)
  assert.equal(result.deletes, 1)
  assert.equal(result.foreignStayedEnabled, true)
})

test('任务和资源管理器使用固定本地程序与参数，拒绝网络路径且没有真实启动', { skip: !isWindows }, async t => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'Memory Hub 便携 ')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const filename = join(root, 'isolated.db')
  const invocations = []
  let launchCount = 0
  const volumes = new Set([root, process.execPath, import.meta.dirname].map(path => path.slice(0, 3).toUpperCase()))
  const windows = createWindowsBackupTools({
    async execute(executable, args, options) {
      invocations.push({ executable, args, options })
      assert.equal(options.shell, false)
      if (win32.basename(executable) === 'mountvol.exe') return { stdout: [...volumes].join('\r\n') }
      const request = JSON.parse(options.env.MEMORY_HUB_BACKUP_TASK_REQUEST)
      return { stdout: JSON.stringify({ status: request.action === 'install' ? 'enabled' : 'missing', reason: 'ok' }) }
    },
    launch(executable, args, options) {
      launchCount++
      assert.equal(executable, win32.join(process.env.SystemRoot, 'explorer.exe'))
      assert.deepEqual(args, [`"${root}"`])
      assert.equal(options.shell, false)
      const child = new EventEmitter()
      child.unref = () => {}
      queueMicrotask(() => child.emit('spawn'))
      return child
    }
  })
  assert.equal((await windows.task(filename, 'query')).status, 'missing')
  assert.equal((await windows.task(filename, 'install')).status, 'enabled')
  const install = invocations.at(-1)
  assert.equal(install.executable, powershell)
  assert.deepEqual(install.args.slice(0, 4), ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand'])
  assert.equal(Buffer.from(install.args[4], 'base64').toString('utf16le'), taskProgram)
  const request = JSON.parse(install.options.env.MEMORY_HUB_BACKUP_TASK_REQUEST)
  const script = realpathSync.native(resolve(import.meta.dirname, '..', 'scripts', 'backup-tick.mjs'))
  assert.deepEqual(Object.keys(request).sort(), ['action', 'arguments', 'executable', 'instance', 'marker', 'workingDirectory'])
  assert.equal(request.executable, realpathSync.native(process.execPath))
  assert.equal(request.arguments, `"${script}" --db "${filename}"`)
  assert.equal(request.workingDirectory, win32.dirname(win32.dirname(script)))
  assert.match(request.marker, /^Memory Hub Backup v1 [a-f0-9]{64}$/)
  await assert.rejects(windows.open('\\\\host\\share'), /本地路径/)
  const blocked = await windows.task('\\\\host\\share\\memory-hub.db', 'install')
  assert.equal(blocked.status, 'unknown')
  assert.equal(blocked.httpStatus, 409)
  assert.equal(launchCount, 0)
  assert.deepEqual(await windows.open(root), { requested: true })
  assert.equal(launchCount, 1)
})

test('HTTP 任务操作需要确认并返回任务状态，任务开关和备份计划相互独立', async t => {
  const root = mkdtempSync(join(tmpdir(), 'memory-hub-backup-task-'))
  const filename = join(root, 'data.db')
  const actions = []
  let current = 'missing'
  const windows = {
    task(path, act) {
      assert.equal(path, realpathSync.native(filename))
      actions.push(act)
      if (act === 'remove') return { status: 'unknown', detail: '归属无法确认', httpStatus: 409 }
      if (act === 'install' || act === 'enable') current = 'enabled'
      if (act === 'disable') current = 'disabled'
      return { status: current, detail: '测试任务状态' }
    },
    open(path) {
      assert.equal(path, `${realpathSync.native(filename)}.backups`)
      return { requested: true }
    }
  }
  const app = createApp({ filename, backupOptions: { windows } })
  const server = app.listen(0, '127.0.0.1')
  t.after(async () => {
    await new Promise(resolve => server.close(resolve))
    app.locals.db.close()
    rmSync(root, { recursive: true, force: true })
  })
  await once(server, 'listening')
  const base = 'http://127.0.0.1:' + server.address().port + '/api/backups'
  async function call(path, body, status = 200) {
    const response = await fetch(base + path, body === undefined ? undefined : {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
    })
    const result = await response.json()
    assert.equal(response.status, status, JSON.stringify(result))
    return result
  }
  assert.deepEqual(await call('/task'), { status: 'missing', detail: '测试任务状态' })
  assert.deepEqual(await call('/task', { action: 'install', confirm: false }, 400),
    { status: 'unknown', detail: '请确认有效的 Windows 任务操作' })
  assert.deepEqual(await call('/task', { action: 'install', confirm: true, command: 'other' }, 400),
    { status: 'unknown', detail: '备份请求字段无效' })
  assert.equal((await call('/task', { action: 'install', confirm: true })).status, 'enabled')
  assert.deepEqual(await call('/task', { action: 'remove', confirm: true }, 409), { status: 'unknown', detail: '归属无法确认' })
  assert.equal((await call('/task', { action: 'disable', confirm: true })).status, 'disabled')
  assert.equal((await call('/task', { action: 'enable', confirm: true })).status, 'enabled')
  assert.deepEqual(actions, ['query', 'install', 'remove', 'disable', 'enable'])
  const state = await call('')
  assert.equal(state.enabled, false)
  assert.equal(existsSync(state.directory), false)
  await call('/open', {}, 404)
  await call('/plan', { enabled: false, intervalHours: 6, keep: 14 })
  assert.deepEqual(await call('/open', {}), { requested: true })
  assert.equal((await createWindowsBackupTools({ platform: 'linux' }).task(filename, 'query')).status, 'unsupported')
})