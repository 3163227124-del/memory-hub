// Validate an actual local sync, without printing file names or any conversation text.
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { lstat, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { spawn } from 'node:child_process'
import { DatabaseSync } from 'node:sqlite'
import { defaultFile, sources } from '../server/db.js'
import { sourcePaths } from '../server/adapters/index.js'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../',import.meta.url))
async function fingerprint(path, hash = true) {
  try {
    const stat = await lstat(path)
    if (!stat.isFile()) return null
    const h = createHash('sha256')
    if (hash) for await (const chunk of createReadStream(path)) h.update(chunk)
    return [stat.size, stat.mtimeMs, h.digest('hex')]
  } catch (error) {
    if (error.code === 'ENOENT') return null
    throw new Error('无法检查本机来源的元数据')
  }
}
async function inspect() {
  const output = {}
  for (const [source, path] of Object.entries(sourcePaths())) {
    if (source === 'alma-md') {
      output[source] = await Promise.all(['MEMORY.md','USER.md'].map(name => fingerprint(join(path,name))))
    } else if (source === 'codex') {
      const files = []
      async function walk(dir) {
        const entries = await readdir(dir,{withFileTypes:true}).catch(e=>{ if(e.code==='ENOENT') return []; throw e })
        for (const entry of entries) {
          const file = join(dir,entry.name)
          if (entry.isDirectory() && !/^(?:secrets?|credentials?|auth|mcp_oauth_tokens)$/i.test(entry.name)) await walk(file)
          if (entry.isFile() && /\.jsonl$/i.test(entry.name)) files.push([file,await fingerprint(file,false)])
        }
      }
      await walk(path)
      output[source] = files.sort(([a],[b])=>a.localeCompare(b))
    } else {
      output[source] = await fingerprint(path)
      output[source+'-wal'] = await fingerprint(path+'-wal',false)
    }
  }
  return output
}
const before = await inspect()
const command = JSON.parse((await import('node:fs')).readFileSync(join(root,'package.json'),'utf8')).scripts.sync
const [,file,...args] = command.split(' ')
if(!command.startsWith('node ') || !file) throw new Error('未找到同步入口')
const child = spawn(process.execPath,[file,...args],{cwd:root,stdio:'ignore',windowsHide:true})
const code = await new Promise((res,rej)=>{child.once('error',rej);child.once('close',res)})
const after = await inspect()
const unchanged = Object.fromEntries(Object.keys(before).map(k=>[k,before[k]===null && after[k]===null?'absent':JSON.stringify(before[k]) === JSON.stringify(after[k])]))
console.log(JSON.stringify({syncExit:code,unchanged}))
if (code !== 0) process.exitCode = 1
else {
  const db = new DatabaseSync(process.env.MEMORY_HUB_DB || defaultFile,{readOnly:true})
  try {
    const summary=db.prepare(`SELECT r.source,r.status,r.scanned,r.added,r.updated,r.duration_ms,
      count(s.id) sessions,sum(s.message_count) messages,sum(s.redactions) redactions,
      CASE WHEN r.source='alma' THEN instr(r.warnings_json,'memories')>0 END almaWarning
      FROM source_status r LEFT JOIN sessions s ON s.source=r.source GROUP BY r.source ORDER BY r.source`).all()
    console.table(summary)
    if(sources.some(id=>!summary.some(r=>r.source===id && r.status!=='error' && r.sessions))) process.exitCode=1
  } finally {db.close()}
}
