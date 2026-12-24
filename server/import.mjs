import { hostname } from 'node:os'
import { lstatSync } from 'node:fs'
import { setImmediate } from 'node:timers/promises'
import { openDb, now, transaction, sources, allSources, directorySources } from './db.js'
import { codex } from './adapters/codex.js'
import { readSource, sourcePaths } from './adapters/index.js'
import { hash, check } from './util.js'
import { assignProject } from './projects.js'
import { redact, sanitize } from './redact.js'

const syncing = new WeakSet()
function putSession(db,source,raw,device,onNewMessages) {
  const stats = { redactions: 0 }
  const clean = sanitize(raw,stats)
  const external = clean.external_id.includes('[REDACTED]') ? hash(raw.external_id).slice(0,32) : clean.external_id
  const id = `${source}:${external}`
  const digest = hash(JSON.stringify(clean))
  const previous = db.prepare('SELECT content_hash,pinned,project_id FROM sessions WHERE id=?').get(id)
  if (previous?.content_hash === digest) return { ...stats,id,content_hash:digest,kind:'unchanged',new_message_ids:[] }
  return transaction(db,()=>{
    const oldMessageIds = previous
      ? new Set(db.prepare('SELECT id FROM messages WHERE session_id=?').all(id).map(r=>r.id))
      : new Set()
    const project = previous?.pinned ? previous.project_id : assignProject(db,clean.cwd,device)
    const messages = clean.messages.filter(m=>typeof m.content==='string' && m.content.trim())
    db.prepare(`INSERT INTO sessions(id,source,external_id,project_id,title,cwd,device_name,model,message_count,
      started_at,updated_at,content_hash,raw_path,redactions) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET project_id=excluded.project_id,title=excluded.title,cwd=excluded.cwd,
      device_name=excluded.device_name,model=excluded.model,message_count=excluded.message_count,
      started_at=excluded.started_at,updated_at=excluded.updated_at,content_hash=excluded.content_hash,
      raw_path=excluded.raw_path,redactions=excluded.redactions`).run(id,source,external,project,clean.title || '未命名会话',
      clean.cwd ?? null,device,clean.model ?? null,messages.length,clean.started_at ?? null,clean.updated_at ?? null,
      digest,clean.raw_path ?? null,stats.redactions)
    db.prepare('DELETE FROM messages WHERE session_id=?').run(id)
    const insert = db.prepare(`INSERT INTO messages(id,session_id,seq,role,content,timestamp,tool_summary,token_estimate)
      VALUES(?,?,?,?,?,?,?,?)`)
    const counts = new Map()
    const new_message_ids = []
    for (const [seq,m] of messages.entries()) {
      const identity = m.id && !String(m.id).includes('[REDACTED]') ? m.id : hash(JSON.stringify([m.role,m.content,m.timestamp]))
      const occurrence = counts.get(identity) || 0
      counts.set(identity,occurrence+1)
      const mid = 'msg-'+hash(JSON.stringify([id,identity,occurrence])).slice(0,28)
      if (!oldMessageIds.has(mid)) new_message_ids.push(mid)
      const tokens = Math.ceil(Buffer.byteLength(m.content)/3.5)
      insert.run(mid,id,seq,m.role,m.content,m.timestamp ?? null,m.tool_summary ?? null,tokens)
    }
    db.prepare('UPDATE projects SET updated_at=? WHERE id=?').run(now(),project)
    // Commit new decisions together with their source messages. Otherwise a failed
    // capture would look like an unchanged transcript on the next scan.
    const captured = new_message_ids.length && onNewMessages && !clean.delegated
      ? onNewMessages(id,new_message_ids)
      : null
    return { ...stats,id,content_hash:digest,kind:previous?'updated':'added',new_message_ids,captured }
  })
}

async function syncOne(db,source,path,device,onSessionChange,codexCache,onNewMessages) {
  const started = Date.now(), started_at = now(), warnings = new Set()
  let retryImport = false
  let status = 'healthy', scanned = 0, added = 0, updated = 0, message_count = 0, redactions = 0, imported = 0
  const warn = (msg,partial = true) => {
    if (partial) status = 'partial'
    warnings.add(redact(msg))
  }
  try {
    const stat = path && lstatSync(path,{throwIfNoEntry:false})
    if (!stat) {
      status = 'missing'
      warnings.add('未找到本机来源')
    } else if (stat.isSymbolicLink() || (directorySources.has(source) ? !stat.isDirectory() : !stat.isFile())) {
      status = 'error'
      warnings.add('来源路径类型不安全，已跳过')
    } else {
      const records = source === 'codex' && codexCache ? codex(path, warn, codexCache) : readSource(source,path,warn)
      for await (const item of records) {
        scanned++
        try {
          const result = putSession(db,source,item,device,onNewMessages)
          imported++
          added += Number(result.kind==='added')
          updated += Number(result.kind==='updated')
          if (result.kind !== 'unchanged' && onSessionChange) onSessionChange(source, result)
          message_count += item.messages.length
          redactions += result.redactions
        } catch {
          retryImport = true
          warn('部分会话无法建立索引，已回滚对应会话')
        }
        if (scanned%5===0) await setImmediate()
      }
      if (status==='partial' && !imported) status = 'error'
    }
  } catch {
    status = imported ? 'partial' : 'error'
    warnings.add('读取来源失败，保留先前索引')
  }
  const row = { source,status,scanned,added,updated,message_count,warnings:[...warnings],redactions,
    duration_ms:Date.now()-started,started_at,synced_at:now() }
  if (retryImport) row.retryImport = true
  db.prepare(`INSERT INTO source_sync_runs(source,status,scanned,added,updated,message_count,warnings_json,redactions,
    duration_ms,started_at,synced_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)`).run(source,status,scanned,added,updated,message_count,
    JSON.stringify(row.warnings),redactions,row.duration_ms,started_at,row.synced_at)
  return row
}

export async function syncSources(db,{ paths=sourcePaths({includeOptional:true}), selected=sources, extractMarkdown=true, onSessionChange, codexCache, onNewMessages }={}) {
  check(!syncing.has(db),'同步正在进行',409)
  check(Array.isArray(selected) && selected.length && selected.every(s=>allSources.includes(s)),'未知来源')
  syncing.add(db)
  try {
    const runs = []
    for (const source of new Set(selected)) runs.push(await syncOne(db,source,paths[source],redact(hostname()),onSessionChange,codexCache,onNewMessages))
    if (extractMarkdown) {
      const markdown = runs.find(run=>run.source==='alma-md' && run.scanned>0)
      if (markdown) {
        const { extract } = await import('./extract.js')
        markdown.candidates_added = extract(db,{source:'alma-md'}).added
      }
    }
    return runs
  } finally { syncing.delete(db) }
}

if (import.meta.main) {
  const db = openDb()
  try {
    const runs = await syncSources(db)
    console.table(runs.map(({source,status,scanned,added,updated,message_count,redactions,duration_ms})=>
      ({source,status,scanned,added,updated,message_count,redactions,duration_ms})))
    for (const r of runs) for (const msg of r.warnings) console.log(r.source,msg)
    if (runs.some(r=>r.status==='error')) process.exitCode = 1
  } finally { db.close() }
}
