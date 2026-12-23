// A second, independent audit. Never print matching strings or original rows.
import { DatabaseSync } from 'node:sqlite'
import { defaultFile } from './db.js'
import { pathToFileURL } from 'node:url'
import { resolve } from 'node:path'

const patterns = {
  keys: /(?:sk-[a-zA-Z0-9_-]{12,}|AIza[\w-]{14,}|gh[pousr]_[\w-]{12,}|github_pat_[\w-]{12,}|xox[baprs]-[\w-]{10,}|(?:AKIA|ASIA)[A-Z0-9]{16})/g,
  auth: /\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi,
  privateKeys: /-----BEGIN (?:[A-Z0-9 ]{1,40} )?PRIVATE KEY-----/g,
  jwt: /\beyJ[\w-]{5,}\.[\w-]{6,}\.[\w-]{6,}/g,
  embeddedAuth: /\b(?:https?|ssh|s3|postgres(?:ql)?|mysql):\/\/[^\s/@:]+:[^\s/@]+@/gi,
}
const forbidden = /(?:^|[\\/])(?:providers\.json|auth\.json|secrets?|mcp_oauth_tokens|caller-keys\.json|[^\\/]+\.(?:key|pem|p12|pfx|jks))(?:$|[\\/])/i
export function scanStrings(values) {
  const counts = Object.fromEntries(Object.keys(patterns).map(key => [key, 0]))
  for (const value of values) {
    if (typeof value !== 'string') continue
    for (const [key,re] of Object.entries(patterns)) counts[key] += value.match(re)?.length ?? 0
  }
  return counts
}
function domainTables(db) {
  return db.prepare(`SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '%_fts%'`).all().map(r=>r.name).filter(name=>/^[a-z_]+$/i.test(name))
}
export function audit(db, bundle) {
  const tables = domainTables(db)
  let rows = 0
  function* texts() {
    for (const table of tables) {
      for (const row of db.prepare(`SELECT * FROM ${table}`).iterate()) {
        rows++
        yield* Object.values(row)
      }
    }
  }
  db.exec('BEGIN')
  try {
    const database = scanStrings(texts())
    const forbiddenPaths = db.prepare('SELECT DISTINCT raw_path FROM sessions').all().filter(x => forbidden.test(x.raw_path)).length
    const exported = scanStrings([JSON.stringify(bundle)])
    const integrity = db.prepare('PRAGMA quick_check').get().quick_check === 'ok'
    const fkIssues = db.prepare('PRAGMA foreign_key_check').all().length
    const passed = !!bundle && integrity && !fkIssues && !forbiddenPaths && ![...Object.values(database), ...Object.values(exported)].some(Boolean)
    return {passed,rows,integrity,fkIssues,forbiddenPaths,database,exported}
  } finally { db.exec('ROLLBACK') }
}
if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const db = new DatabaseSync(process.env.MEMORY_HUB_DB || defaultFile, {readOnly:true})
  try {
    // Run the real export on a private snapshot so an export audit cannot change the real DB.
    const {createVersioning} = await import('./versioning.mjs')
    const dbCopy = new DatabaseSync(':memory:')
    try {
      dbCopy.exec('PRAGMA foreign_keys=OFF')
      const tables = domainTables(db).filter(name=>name!=='messages')
      db.exec('BEGIN')
      try {
        for (const t of tables) {
          dbCopy.exec(db.prepare('select sql from sqlite_schema where name=?').get(t).sql)
          const cols = db.prepare(`PRAGMA table_info(${t})`).all()
          const add = dbCopy.prepare(`INSERT INTO ${t} VALUES(${cols.map(()=>'?').join(',')})`)
          for (const row of db.prepare(`SELECT * FROM ${t}`).iterate()) add.run(...Object.values(row))
        }
      } finally { db.exec('ROLLBACK') }
      const bundle = createVersioning(dbCopy).exportBundle()
      const result = audit(db,bundle)
      console.log(JSON.stringify(result,null,2))
      if (!result.passed) process.exitCode = 1
    } finally { dbCopy.close() }
  } finally { db.close() }
}
