import { lstatSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { randomUUID } from 'node:crypto'
import { device as thisDevice, moveMemoryProject, nextTimestamp, saveProjectMerge, UNEDITED_AT } from './history/store.mjs'
import { detect } from './history/conflicts.mjs'
import { now, transaction } from './db.js'
import { redact, sanitize } from './redact.js'
import { check, hash, required } from './util.js'

const unique = values => [...new Set(values.filter(Boolean))]
const rememberPrev = (list, value) => [value, ...(Array.isArray(list) ? list.filter(item => item !== value) : [])].slice(0, 12)
function dedupeObserved(entries) {
  const seen = new Set(), out = []
  for (const pair of entries) {
    if (!Array.isArray(pair) || pair.length !== 2) continue
    const tag = JSON.stringify(pair)
    if (!seen.has(tag)) { seen.add(tag); out.push(pair) }
  }
  return out
}
const normalized = text => (text || '').normalize('NFKC').replaceAll('\\','/').replace(/\/+$/, '').trim().toLowerCase()
// Keep POSIX case and Unicode intact. Relative legacy rules used Windows semantics.
export function pathKey(path) {
  const value = path.replace(/[/\\]+$/, '')
  return path.startsWith('/') ? value : value.replaceAll('\\','/').toLowerCase()
}
const parse = row => ({ ...row, paths: JSON.parse(row.root_paths_json), aliases: JSON.parse(row.aliases_json), devices: JSON.parse(row.devices_json) })
const key = name => normalized(name).replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-|-$/g, '') || 'project'

// Never access UNC paths, run git hooks, follow links to files or read git credential helpers.
export function localPath(path,platform=process.platform) {
  if (typeof path!=='string' || /[\x00-\x1f]|\[REDACTED\]|(?:^|[\\/])\.{1,2}(?:[\\/]|$)/i.test(path)) return false
  return platform==='win32' ? /^[a-z]:[\\/][^:]*$/i.test(path)
    : /^\/(?!\/)/.test(path) && !path.includes('\\')
}
// Check parents before their children so a link cannot redirect a probe.
export function localStat(path) {
  if (!localPath(path)) return null
  const parts = []
  for (let dir=resolve(path);;dir=dirname(dir)) {
    parts.push(dir)
    if (dir===dirname(dir)) break
  }
  let stat
  while (parts.length) {
    stat = lstatSync(parts.pop(),{throwIfNoEntry:false})
    if (!stat || stat.isSymbolicLink() || (parts.length && !stat.isDirectory())) return null
  }
  return stat
}
function gitConfigFile(path,gitStat) {
  const dotGit = join(path, '.git')
  if (gitStat.isDirectory()) return join(dotGit, 'config')
  if (!gitStat.isFile() || gitStat.size > 4096 || gitStat.nlink > 1) return null
  const first = readFileSync(dotGit, 'utf8').split(/\r?\n/)[0] || ''
  const match = /^gitdir:\s*(.+)$/i.exec(first.trim())
  if (!match) return null
  const gitDir = resolve(path, match[1].trim())
  if (!localStat(gitDir)?.isDirectory()) return null
  const commonFile = join(gitDir, 'commondir')
  const commonStat = lstatSync(commonFile, { throwIfNoEntry: false })
  if (commonStat) {
    if (!commonStat.isFile() || commonStat.size > 4096 || commonStat.nlink > 1) return null
    const relCommon = readFileSync(commonFile, 'utf8').trim()
    if (!relCommon) return null
    const commonDir = resolve(gitDir, relCommon)
    if (!localStat(commonDir)?.isDirectory()) return null
    return join(commonDir, 'config')
  }
  return join(gitDir, 'config')
}
// Config must name a network remote. Only stored rows may use the canonical host/path form.
export function remoteKey(value,stored=true) {
  if (!value || value.length>2048) return null
  const url = /^(https|ssh|git):\/\/([^/]+)\/(.+)$/i.exec(value)
  const scp = /^git@([^:/]+):(.+)$/i.exec(value)
  let server,repo
  if (url) {
    server = url[1].toLowerCase()==='ssh' ? url[2].replace(/^git@/,'') : url[2]
    repo = url[3]
  } else if (scp) {
    server = scp[1]
    repo = scp[2]
  } else if (stored) {
    const slash = value.indexOf('/')
    if (slash<1) return null
    server = value.slice(0,slash)
    repo = value.slice(slash+1)
  } else return null
  server = server.toLowerCase()
  repo = repo.replace(/\/$/,'').replace(/\.git$/i,'')
  if (!/^(?:[a-z0-9][a-z0-9-]*\.)+[a-z]{2,}(?::\d{1,5})?$/.test(server) ||
      !repo.split('/').every(part=>/^[\w.-]+$/.test(part) && part!=='.' && part!=='..')) return null
  const key = server+'/'+(server==='github.com' ? repo.toLowerCase() : repo)
  return redact(key)===key ? key : null
}
function origin(path) {
  try {
    if (!localStat(path)?.isDirectory()) return null
    // A nested repository without a usable origin still stops the search.
    let marker
    for (path=resolve(path);path!==dirname(path);path=dirname(path)) {
      marker = lstatSync(join(path,'.git'),{throwIfNoEntry:false})
      if (marker) break
    }
    if (!marker) return null
    const file = gitConfigFile(path,marker)
    if (!file || !localPath(file)) return null
    const stat = lstatSync(file)
    if (!stat.isFile() || stat.size > 262144 || stat.nlink > 1) return null
    let active = false, remote = null
    for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
      if (/^\s*\[/.test(line)) active = /^\s*\[remote\s+"origin"\]/i.test(line)
      else if (active && /^\s*url\s*=/i.test(line)) {
        const next = remoteKey(line.slice(line.indexOf('=')+1).trim(),false)
        if (!next || (remote && remote!==next)) return null
        remote = next
      }
    }
    return remote
  } catch { return null } // workspace may have moved
}

export function listProjects(db, { activity = false } = {}) {
  const counts = db.prepare('SELECT project_id, source, count(*) AS n FROM sessions GROUP BY project_id,source').all()
  const result = db.prepare(`SELECT p.*,count(m.id) memory_count,
    count(*) FILTER(WHERE m.category='workflow') workflow_count,
    count(*) FILTER(WHERE m.category='failure') failure_count,
    count(*) FILTER(WHERE m.category='task') task_count
    FROM projects p LEFT JOIN memories m ON m.project_id=p.id AND m.status='active'
    GROUP BY p.id ORDER BY p.id='inbox',p.updated_at DESC,p.id`).all()
  // Project metadata changes on import. A session timestamp is the user's work time.
  const latest = activity && db.prepare(`SELECT id, title, source, updated_at
    FROM sessions WHERE project_id=? ORDER BY updated_at DESC,id LIMIT 1`)
  return result.map(row => {
    const by_source = Object.fromEntries(counts.filter(x=>x.project_id===row.id).map(x=>[x.source,x.n]))
    const project = { ...parse(row), by_source, session_count: Object.values(by_source).reduce((sum,n)=>sum+n,0) }
    if (activity) project.latest_session = latest.get(row.id) || null
    return project
  })
}

function save(db, p) {
  db.prepare(`INSERT INTO projects(id,name,slug,description,root_paths_json,git_remote,aliases_json,devices_json,status,created_at,updated_at)
    VALUES(?,?,?,?,?,?,?,?,'active',?,?) ON CONFLICT(id) DO UPDATE SET name=excluded.name,description=excluded.description,
    root_paths_json=excluded.root_paths_json, git_remote=excluded.git_remote,aliases_json=excluded.aliases_json,
    devices_json=excluded.devices_json,updated_at=excluded.updated_at`).run(p.id,p.name,p.slug,p.description || '',
      JSON.stringify(unique(p.paths)),p.git_remote || null,JSON.stringify(unique(p.aliases)),JSON.stringify(unique(p.devices)),p.created_at || now(),now())
  return p.id
}
function project(db,id) {
  const row = db.prepare('SELECT * FROM projects WHERE id=?').get(id)
  check(row,'项目不存在',404)
  return parse(row)
}
function fresh(name, id = randomUUID()) {
  return { id, name, slug: key(name).slice(0,60)+'-'+id.slice(-10), paths: [], aliases: [], devices: [], created_at: now() }
}
// Bundle v1 has two independent lists, not a mapping of devices to roots.
// Keep evidence and enabled aliases in local settings, outside the portable data.
const localKey = id => 'project-local:'+id
export function projectLocal(db,row) {
  const stored = db.prepare('SELECT value_json FROM sync_settings WHERE key=?').get(localKey(row.id))
  if (stored) return JSON.parse(stored.value_json)
  if (!row.root_paths_json) return {observed:[],aliases:[]}
  const {paths,devices,aliases} = parse(row)
  const observed = devices.length<=1 ? paths.map(path=>[devices[0] || thisDevice(),pathKey(path)]) :
    db.prepare('SELECT DISTINCT device_name,cwd FROM sessions WHERE project_id=? AND pinned=0 AND cwd IS NOT NULL').all(row.id)
      .map(s=>[s.device_name || thisDevice(),pathKey(s.cwd)])
  return {observed,aliases}
}
export function saveLocal(db,id,local) {
  db.prepare(`INSERT INTO sync_settings(key,value_json,updated_at) VALUES(?,?,?)
    ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json,updated_at=excluded.updated_at
    WHERE value_json<>excluded.value_json`).run(localKey(id),JSON.stringify(local),now())
}
export function localRoots(db,row) {
  const roots = new Set(projectLocal(db,row).observed.filter(([d])=>d===thisDevice()).map(([,path])=>path))
  for (const {root} of db.prepare('SELECT root FROM project_path_rules WHERE project_id=?').all(row.id)) roots.add(root)
  return roots
}
function projectMappings(db) {
  const rows = db.prepare("SELECT * FROM projects WHERE id!='inbox' ORDER BY id").all().map(parse)
  const rules = db.prepare('SELECT root,project_id FROM project_path_rules ORDER BY length(root) DESC').all()
  for (const row of rows) row.local = projectLocal(db,row)
  function explicit(cwd) {
    const path = pathKey(cwd), name = normalized(path.split('/').pop())
    const rule = rules.find(({root})=>root && (path===root || path.startsWith(root+'/')))
    if (rule) return rows.find(r=>r.id===rule.project_id)
    return rows.find(r=>r.local.aliases.some(a=>pathKey(a)===path || normalized(a)===name))
  }
  return { rows, explicit }
}
export function assignProject(db,cwd,device=thisDevice()) {
  const name = cwd?.replaceAll('\\','/').replace(/\/+$/, '').split('/').pop()
  if (!name || /^[a-z]:$/i.test(name) || cwd.includes('[REDACTED]')) return 'inbox'
  const { rows, explicit } = projectMappings(db)
  const path = pathKey(cwd)
  const rule = explicit(cwd)
  let p = rule || rows.find(r=>r.local.observed.some(([d,root])=>device===d && path===root))
  const remote = rule ? null : remoteKey(p?.git_remote) || origin(cwd)
  if (!p && remote) {
    const matches = rows.filter(r=>remoteKey(r.git_remote)===remote)
    if (matches.length===1) p = matches[0]
  }
  if (!p) {
    const id = 'p-'+hash(remote || JSON.stringify([device,path])).slice(0,20)
    p = fresh(name,rows.some(r=>r.id===id) ? randomUUID() : id)
    p.local = {observed:[],aliases:[]}
  }
  const known = p.local.observed.some(([d,root])=>device===d && path===root)
  if (!known || !p.devices.includes(device) || (remote && !p.git_remote)) {
    if (!known) p.local.observed.push([device,path])
    p.paths.push(cwd)
    p.devices.push(device)
    p.git_remote ||= remote
    transaction(db,()=>{
      save(db,p)
      saveLocal(db,p.id,p.local)
    })
  }
  return p.id
}

export function saveProject(db, input, id) {
  return transaction(db,()=>{
    const data = sanitize(input)
    check(id!=='inbox','不能修改收件箱')
    const p = id ? project(db,id) : fresh(required(data.name))
    const local = projectLocal(db,p)
    if (data.action==='merge') {
      const target = project(db,required(data.target_id))
      check(id && id!==target.id && target.id!=='inbox')
      const sourceRow = db.prepare('SELECT * FROM projects WHERE id=?').get(id)
      const merged = projectLocal(db,target)
      merged.observed = dedupeObserved([...merged.observed,...local.observed])
      merged.imports = unique([...(merged.imports || []),...(local.imports || [])])
      merged.aliases = unique([...merged.aliases,...local.aliases])
      // Keep the old display name searchable without making it a basename rule.
      saveLocal(db,target.id,merged)
      db.prepare('DELETE FROM sync_settings WHERE key=?').run(localKey(id))
      target.aliases.push(p.name,...p.aliases)
      target.paths.push(...p.paths)
      target.devices.push(...p.devices)
      target.git_remote ||= p.git_remote
      save(db,target)
      for (const table of ['sessions','memory_conflicts','project_path_rules']) db.prepare(`UPDATE ${table} SET project_id=? WHERE project_id=?`).run(target.id,id)
      const moved = db.prepare('SELECT * FROM memories WHERE project_id=? ORDER BY id').all(id)
      const movedIds = moved.map(row => moveMemoryProject(db,row,target.id,{author_agent:'user'},`项目「${p.name}」已合并至「${target.name}」`).id)
      saveProjectMerge(db,id,{
        id,name:sourceRow.name,slug:sourceRow.slug,description:sourceRow.description,
        root_paths_json:sourceRow.root_paths_json,git_remote:sourceRow.git_remote,
        aliases_json:sourceRow.aliases_json,devices_json:sourceRow.devices_json,
        status:`merged:${target.id}`,target_id:target.id,created_at:sourceRow.created_at,
        updated_at:nextTimestamp(local.meta?.updated_at),imports:local.imports || [],
      })
      db.prepare('DELETE FROM projects WHERE id=?').run(id)
      if (movedIds.length) detect(db,movedIds)
      return project(db,target.id)
    }
    const prevName = p.name, prevDesc = p.description
    if (data.name!==undefined) p.name = required(data.name)
    if (data.description!==undefined) { check(typeof data.description==='string'); p.description=data.description.slice(0,4000) }
    if (!id) {
      local.meta = { updated_at: p.created_at, name_at: p.created_at, desc_at: p.created_at, prev_names: [], prev_descs: [] }
    } else {
      const nameChanged = data.name!==undefined && p.name!==prevName
      const descChanged = data.description!==undefined && p.description!==prevDesc
      if (nameChanged || descChanged) {
        const stamp = nextTimestamp(local.meta?.updated_at)
        const prev = local.meta || { updated_at: UNEDITED_AT, name_at: UNEDITED_AT, desc_at: UNEDITED_AT, prev_names: [], prev_descs: [] }
        local.meta = {
          updated_at: stamp,
          name_at: nameChanged ? stamp : (prev.name_at || UNEDITED_AT),
          desc_at: descChanged ? stamp : (prev.desc_at || UNEDITED_AT),
          prev_names: nameChanged ? rememberPrev(prev.prev_names, prevName) : (prev.prev_names || []),
          prev_descs: descChanged ? rememberPrev(prev.prev_descs, prevDesc) : (prev.prev_descs || []),
        }
      }
    }
    function mapping(values) {
      check(Array.isArray(values) && values.length<=200)
      return unique(values.map(v=>required(v,1024)))
    }
    if (data.aliases!==undefined) {
      const aliases = mapping(data.aliases)
      local.aliases = aliases.filter(a=>!p.aliases.includes(a) || local.aliases.includes(a))
      p.aliases = aliases
    }
    let rules
    if (data.paths!==undefined || data.root_paths!==undefined) {
      const requested = mapping(data.paths ?? data.root_paths)
      const old = new Set(db.prepare('SELECT root FROM project_path_rules WHERE project_id=?').all(p.id).map(r=>r.root))
      // The editor posts the full display list, including other devices' paths.
      rules = requested.filter(path=>old.has(pathKey(path)) || !p.paths.includes(path) ||
        (data.name===undefined && local.observed.some(([,root])=>root===pathKey(path))))
      // Replacing rules must not erase observed or imported history.
      p.paths = unique([...requested,...p.paths.filter(path=>!old.has(pathKey(path)) || local.observed.some(([,root])=>root===pathKey(path)))])
    }
    save(db,p)
    saveLocal(db,p.id,local)
    if (rules) {
      db.prepare('DELETE FROM project_path_rules WHERE project_id=?').run(p.id)
      const addRule = db.prepare(`INSERT INTO project_path_rules(root,project_id) VALUES(?,?)
        ON CONFLICT(root) DO UPDATE SET project_id=excluded.project_id`)
      for (const root of rules) addRule.run(pathKey(root),p.id)
    }
    if (rules || data.aliases!==undefined) {
      const { explicit } = projectMappings(db)
      for (const s of db.prepare('SELECT id,cwd FROM sessions WHERE pinned=0 AND project_id<>?').all(p.id)) {
        if (s.cwd && explicit(s.cwd)?.id===p.id) move(db,s.id,p.id,0)
      }
    }
    return project(db,p.id)
  })
}
function move(db,id,projectId,pinned) {
  const target = project(db,projectId)
  const session = db.prepare('SELECT * FROM sessions WHERE id=?').get(id)
  check(session,'找不到会话',404)
  db.prepare('UPDATE sessions SET project_id=?,pinned=? WHERE id=?').run(projectId,pinned,id)
  const candidates = db.prepare("SELECT * FROM memories WHERE source_session_id=? AND scope='project' AND status='candidate' AND project_id<>? ORDER BY id").all(id,projectId)
  const movedIds = candidates.map(row => moveMemoryProject(db,row,projectId,{author_agent:'user'},`会话移至「${target.name}」`).id)
  if (session.device_name && !target.devices.includes(session.device_name)) {
    target.devices.push(session.device_name)
    save(db,target)
  }
  if (movedIds.length) detect(db,movedIds)
  return { ...session,project_id:projectId,pinned }
}
export function moveSession(db,id,projectId) {
  return transaction(db,()=>move(db,id,required(projectId),1))
}
