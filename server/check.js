import { readdirSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { createApp } from './app.js'

const dir = import.meta.dirname
for (const file of readdirSync(dir, { recursive: true })) {
  if (!/\.(?:js|mjs|ts)$/.test(file)) continue
  const result = spawnSync(process.execPath, ['--check', join(dir, file)], { stdio: 'inherit' })
  if (result.status !== 0) process.exit(1)
}
const app = createApp({ filename: ':memory:' })
try {
  if (app.locals.db.prepare('PRAGMA quick_check').get().quick_check !== 'ok') throw new Error('SQLite schema invalid')
  console.log('Server modules, SQLite schema and routes OK')
} finally { app.locals.db.close() }
