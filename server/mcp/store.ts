import type { DatabaseSync } from 'node:sqlite'
import { now, openDb, transaction } from '../db.js'
import { listProjects } from '../projects.js'
import { coverage, memorySourceSQL, search } from '../queries.js'
import { sanitize } from '../redact.js'
import { createVersioning } from '../versioning.mjs'
import type { Call } from './tools.ts'
import { ensureCallLog } from './diagnostics.mjs'
import { sharedContext } from '../agents/context.mjs'

export { sanitize }

const countHit = `UPDATE memories SET hit_count=hit_count+1, last_accessed_at=?
  WHERE id=? AND current_rev_id IS ?`

// Filter *before* pagination and hit accounting. Only SQL fragments defined here
// enter the statement, including when the user searches for FTS operators or %.
function recall(db: DatabaseSync, args: Call['args'], limit: number, offset: number) {
  const { query, project_id, source, category, status = 'active' } = args
  const where = ['m.status = ?']
  const values = [status]
  if (project_id) { where.push('m.project_id = ?'); values.push(project_id) }
  if (source) { where.push(memorySourceSQL+' = ?'); values.push(source) }
  if (category) { where.push('m.category = ?'); values.push(category) }
  let fts = ''
  if (typeof query === 'string') {
    const term = query.trim()
    if (Array.from(term).length >= 3) {
      fts = 'JOIN memories_fts ON memories_fts.rowid = m.rowid'
      where.push('memories_fts MATCH ?')
      values.push('"' + term.replaceAll('"', '""') + '"')
    } else {
      where.push('(instr(lower(m.title),lower(?)) OR instr(lower(m.content),lower(?)))')
      values.push(term, term)
    }
  }
  const select = db.prepare(`SELECT m.*, ${memorySourceSQL} source FROM memories m ${fts}
    LEFT JOIN sessions s ON s.id=m.source_session_id WHERE ${where.join(' AND ')}
    ORDER BY ${fts ? 'memories_fts.rank,' : ''} m.updated_at DESC, m.id LIMIT ? OFFSET ?`)
  return transaction(db, () => {
    const rows = select.all(...values, limit, offset)
    const hit = db.prepare(countHit)
    const at = now()
    for (const row of rows) {
      hit.run(at, row.id, row.current_rev_id)
      row.hit_count = Number(row.hit_count) + 1
      row.last_accessed_at = at
    }
    return rows
  })
}

export function openStore() {
  const db = openDb()
  const versions = createVersioning(db)
  ensureCallLog(db)
  const log = db.prepare('INSERT INTO mcp_calls(tool,ok,created_at,client) VALUES(?,?,?,?)')

  function dispatch({ name, args }: Call) {
    const input = sanitize(args)
    const { id, project_id, limit = 20, offset = 0 } = input
    switch (name) {
      case 'memory_list': return input.cwd ? sharedContext(db, input.cwd).memories : recall(db, input, limit, offset)
      case 'memory_search': return recall(db, input, limit, offset)
      case 'memory_add': return versions.create({ ...input, author_agent: 'mcp', agent_tag: 'mcp' })
      case 'memory_update': return versions.edit(id, { ...input, author_agent: 'mcp' })
      case 'memory_supersede': return versions.action(id, 'supersede', { ...input, author_agent: 'mcp' })
      case 'memory_conflicts': return versions.conflicts(input.status ?? 'open')
        .filter((row: { project_id: string | null }) => !project_id || row.project_id === project_id).slice(offset, offset + limit)
      case 'project_list': return listProjects(db).slice(offset, offset + limit)
      case 'project_resume_pack': {
        // Generate the pack (including filesystem checks) before taking the write lock.
        const pack = versions.resume(project_id)
        const revisions = new Map<string, string>()
        for (const source of pack.sources) revisions.set(source.memory_id, source.revision_id)
        if (!revisions.size) return pack
        transaction(db, () => {
          // A new conflict can open without changing either source revision.
          const open = db.prepare(`SELECT memory_a_id, memory_b_id FROM memory_conflicts
            WHERE project_id=? AND status='open'`)
          for (const issue of open.iterate(pack.project.id)) {
            revisions.delete(String(issue.memory_a_id))
            revisions.delete(String(issue.memory_b_id))
          }
          const hit = db.prepare(`${countHit} AND project_id=? AND status='active'`)
          const at = now()
          for (const [id, revision] of revisions) hit.run(at, id, revision, pack.project.id)
        })
        return pack
      }
      case 'session_search': return search(db, { q: input.query, type: 'message', source: input.source, project_id, limit, offset })
      case 'coverage_report': return coverage(db)
    }
  }
  return {
    call: (call: Call) => sanitize(dispatch(call)),
    record(name: Call['name'], ok: boolean, client: string | null) {
      // A busy diagnostics table must not turn a committed edit into a retry.
      try { log.run(name, Number(ok), now(), client) } catch { /* Best effort, never log inputs. */ }
    },
    close: () => db.close()
  }
}
