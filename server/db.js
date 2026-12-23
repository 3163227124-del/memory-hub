import { DatabaseSync } from 'node:sqlite'
import { mkdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { homedir } from 'node:os'
import { fileURLToPath } from 'node:url'

// macOS may relocate a downloaded application. Its data must outlive upgrades.
export const defaultFile = process.platform === 'darwin' && fileURLToPath(import.meta.url).includes('.app/Contents/Resources/')
  ? join(homedir(), 'Library', 'Application Support', 'Memory Hub', 'memory-hub.db')
  : fileURLToPath(new URL('../data/memory-hub.db', import.meta.url))
export const now = () => new Date().toISOString()
export const sources = ['alma','alma-md','codex','orca','gemini-antigravity','gemini-cli']

// Extra connectors must never silently expand the original one-click import.
export const editorSources = ['cursor','vscode-copilot','copilot-cli','cline','roo-code']
export const allSources = [...sources,'claude-code','opencode','gemini-native','pi',...editorSources]
export const directorySources = new Set(['codex','alma-md','claude-code','gemini-native','pi',...editorSources])

// The callback must be synchronous. Keep disk reads and async iteration outside this lock.
export function transaction(db, fn) {
  if (db.isTransaction) return fn()
  db.exec('BEGIN IMMEDIATE')
  try {
    const value = fn()
    if (value instanceof Promise) throw new TypeError('Async transaction')
    db.exec('COMMIT')
    return value
  } catch (err) {
    db.exec('ROLLBACK')
    throw err
  }
}

export function openDb(filename = process.env.MEMORY_HUB_DB || defaultFile) {
  if (filename !== ':memory:') mkdirSync(dirname(filename), { recursive: true, mode: 0o700 })
  const db = new DatabaseSync(filename)
  try {
    db.exec('PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON; PRAGMA recursive_triggers=ON; PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL')
    const version = db.prepare('PRAGMA user_version').get().user_version
    if (version > 2) throw new Error('数据库版本高于当前应用')
    if (version < 2) transaction(db, () => {
      db.exec(readFileSync(new URL('./schema.sql', import.meta.url), 'utf8'))
      db.exec('PRAGMA user_version=2')
    })
    return db
  } catch (err) {
    db.close()
    throw err
  }
}
