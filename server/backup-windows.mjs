import { execFile, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { win32 } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { check } from './util.js'
import { directoryAt, operationError } from './backup-files.mjs'
import { taskProgram } from './backup-task.mjs'

const script = fileURLToPath(new URL('../scripts/backup-tick.mjs', import.meta.url))
const encodedProgram = Buffer.from(taskProgram, 'utf16le').toString('base64')
const executeFile = promisify(execFile)
const safePath = path => typeof path === 'string' && /^[a-z]:\\[^:"%\x00-\x1f]*$/i.test(path)
const taskStates = ['missing', 'enabled', 'disabled', 'unknown']
const reasons = {
  exists: [409, '本安装的后台任务已存在，请查询并选择启用或禁用'],
  absent: [404, '本安装的后台任务尚未安装'],
  foreign: [409, '同名 Windows 任务的所有者、执行账户或固定操作不匹配，任务保持原状'],
  unconfirmed: [503, '无法从 Windows 回读并确认任务操作结果'],
  denied: [403, 'Windows 拒绝访问任务，请检查当前账户和任务计划程序策略'],
  scheduler: [503, '无法访问 Windows 任务计划程序，请检查任务计划服务和本机权限']
}
const details = {
  missing: '未找到当前用户的 Memory Hub 后台任务',
  enabled: '当前用户登录时以最低权限运行，每 5 分钟检查一次备份是否到期',
  disabled: '任务已安装并禁用，可在需要时启用'
}

function outcome(status, detail, httpStatus = 200) {
  return { status, detail, httpStatus }
}

export function createWindowsBackupTools({ platform = process.platform, systemRoot = process.env.SystemRoot,
  executable = process.execPath, execute = executeFile, launch = spawn } = {}) {
  async function localVolumes(paths) {
    check(safePath(systemRoot) && paths.every(safePath), 'Windows 后台操作需要本地路径，路径不能含百分号或引号', 409)
    const { stdout } = await execute(win32.join(systemRoot, 'System32', 'mountvol.exe'), [], {
      shell: false, windowsHide: true, timeout: 4000
    })
    const volumes = new Set(stdout.split(/\r?\n/).map(line => line.trim().toUpperCase()).filter(line => /^[A-Z]:\\$/.test(line)))
    check(paths.every(path => volumes.has(path.slice(0, 3).toUpperCase())), '无法确认路径位于本机卷，网络映射不受支持', 409)
  }

  async function task(database, action) {
    if (platform !== 'win32') return outcome('unsupported', '当前平台不支持 Windows 任务计划程序', action === 'query' ? 200 : 501)
    check(['query', 'install', 'enable', 'disable', 'remove'].includes(action), 'Windows 任务操作无效')
    try {
      const runner = realpathSync.native(script)
      const node = realpathSync.native(executable)
      const workingDirectory = win32.dirname(win32.dirname(runner))
      await localVolumes([database, runner, node, workingDirectory])
      const instance = createHash('sha256').update(JSON.stringify([runner.toLowerCase(), database.toLowerCase()])).digest('hex')
      const request = { action, instance, marker: `Memory Hub Backup v1 ${instance}`, executable: node,
        arguments: `"${runner}" --db "${database}"`, workingDirectory }
      const { stdout } = await execute(win32.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
        ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', encodedProgram], {
          shell: false, windowsHide: true, timeout: 15_000, maxBuffer: 64 * 1024,
          env: { ...process.env, MEMORY_HUB_BACKUP_TASK_REQUEST: JSON.stringify(request) }
        })
      const result = JSON.parse(stdout)
      check(taskStates.includes(result?.status), 'Windows 返回了无法识别的任务状态', 502)
      if (Object.hasOwn(reasons, result.reason)) {
        const [status, detail] = reasons[result.reason]
        return outcome(result.status, detail, status)
      }
      check(result.reason === 'ok' && Object.hasOwn(details, result.status), 'Windows 未确认任务状态', 502)
      return outcome(result.status, details[result.status])
    } catch (error) {
      if (error.publicMessage) return outcome('unknown', error.publicMessage, error.statusCode)
      return outcome('unknown', '无法查询或操作 Windows 任务，请检查任务计划服务、权限和本机路径', 503)
    }
  }

  async function open(directory) {
    if (platform === 'darwin') {
      check(directory.startsWith('/') && !directory.startsWith('//') && directoryAt(directory),'本机备份目录不存在',404)
      await execute('/usr/bin/open', [directory], { timeout: 5000 })
      return { requested: true }
    }
    check(platform === 'win32', '当前平台不支持 Windows 文件管理器', 501)
    try {
      await localVolumes([directory])
      check(directoryAt(directory), '备份目录不存在', 404)
      await new Promise((resolve, reject) => {
        const child = launch(win32.join(systemRoot, 'explorer.exe'), [`"${directory}"`], {
          shell: false, windowsVerbatimArguments: true, windowsHide: true, detached: true, stdio: 'ignore'
        })
        child.once('error', reject)
        child.once('spawn', () => { child.unref(); resolve() })
      })
      return { requested: true }
    } catch (error) { throw operationError(error, '无法请求 Windows 文件管理器定位') }
  }

  return { task, open }
}

export const windowsBackups = createWindowsBackupTools()
