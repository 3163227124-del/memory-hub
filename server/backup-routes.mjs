import { check } from './util.js'
import { operationError } from './backup-files.mjs'
import { windowsBackups } from './backup-windows.mjs'

function fields(value, names) {
  check(Object.keys(value).length === names.length && names.every(name => Object.hasOwn(value, name)), '备份请求字段无效')
}

export function registerBackupRoutes({ backups, get, post, windows = windowsBackups }) {
  // These responses contain typed status, literal local paths and a SHA-256 digest.
  const options = { publicResult: true }
  const read = (path, fn) => get(path, (req, res) => {
    fields(req.query, [])
    return fn(req, res)
  }, options)
  const write = (path, names, fn) => post(path, (req, res) => {
    fields(req.query, [])
    fields(req.body, names)
    return fn(req, res)
  }, options)

  async function task(req, res, change = false) {
    let outcome
    try {
      fields(req.query, [])
      let action = 'query'
      if (change) {
        fields(req.body, ['action', 'confirm'])
        check(req.body.confirm === true && ['install', 'enable', 'disable', 'remove'].includes(req.body.action),
          '请确认有效的 Windows 任务操作')
        action = req.body.action
      }
      outcome = backups.directory
        ? await windows.task(backups.sourceFile(), action)
        : { status: 'unsupported', detail: '当前数据库没有可用的本机文件', httpStatus: action === 'query' ? 200 : 409 }
    } catch (error) {
      const failure = operationError(error, '无法确认 Windows 任务状态')
      outcome = { status: 'unknown', detail: failure.publicMessage, httpStatus: failure.statusCode }
    }
    res.status(outcome.httpStatus ?? 200)
    return { status: outcome.status, detail: outcome.detail }
  }

  read('/backups', () => backups.status())
  write('/backups/plan', ['enabled', 'intervalHours', 'keep'], ({ body }) => backups.setPlan(body))
  write('/backups/run', [], () => backups.run())
  write('/backups/:id/verify', [], ({ params }) => backups.verify(params.id))
  write('/backups/:id/restore', ['confirm'], ({ body, params }) => {
    check(body.confirm === true, '请确认恢复到独立目录')
    return backups.restore(params.id)
  })
  write('/backups/open', [], async () => windows.open(await backups.locate()))
  get('/backups/task', (req, res) => task(req, res), options)
  post('/backups/task', (req, res) => task(req, res, true), options)
}