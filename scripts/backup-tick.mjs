import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createBackups } from '../server/backup.mjs'
import { checkSidecars, directoryAt, localFilename, operationError, regularFile } from '../server/backup-files.mjs'
import { check } from '../server/util.js'

async function main() {
  const [, , flag, argument, ...extra] = process.argv
  check(flag === '--db' && argument && !extra.length, '用法为 node scripts/backup-tick.mjs --db <本机数据库绝对路径>')
  const filename = localFilename(argument)
  const directory = `${filename}.backups`
  if (!directoryAt(directory) || !regularFile(join(directory, 'catalog.sqlite'), true)) return
  checkSidecars(filename, true)
  const db = new DatabaseSync(filename, { readOnly: true, timeout: 5000 })
  try {
    db.exec('PRAGMA trusted_schema=OFF')
    const result = await createBackups(db).tick({ graceMs: 5 * 60_000 })
    if (result) console.log(`Memory Hub ${result.kind} backup ${result.id} OK`)
  } finally { db.close() }
}

try { await main() }
catch (error) {
  console.error(operationError(error, '后台任务无法检查备份计划').publicMessage)
  process.exitCode = 1
}