import { watch } from 'node:fs'
import { lstat, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { allSources, directorySources, now, transaction } from './db.js'
import { sourcePaths } from './adapters/index.js'
import { syncSources } from './import.mjs'
import { extractSessionMessages } from './extract.js'
import { captureDecisions } from './agents/decisions.mjs'
import { check, hash } from './util.js'
import { redact } from './redact.js'

const SETTINGS_KEY = 'continuity'
const REMEMBERED_KEY = 'continuity:remembered'
const PENDING_PREFIX = 'continuity:pending:'
const DEFAULT_IDLE_MINUTES = 15
const INLINE_PENDING_LIMIT = 200
const MAX_CURSORS = 2000
const SENSITIVE_NAME = /^(?:secrets?|auth|providers|credentials?|mcp_oauth_tokens|caller-keys|.*[.-]key)(?:\.|$)/i
const MATCH_FILES = {
  cursor: name => /^[^.].*\.(?:jsonl|txt)$/i.test(name),
  'copilot-cli': name => name === 'events.jsonl',
  'vscode-copilot': name => /^[^.].*\.jsonl?$/i.test(name),
  cline: name => name === 'ui_messages.json',
  'roo-code': name => name === 'ui_messages.json',
  'alma-md': name => name === 'MEMORY.md' || name === 'USER.md',
  codex: name => /^rollout-[\w.-]+\.jsonl$/i.test(name),
  'claude-code': name => /^[\w-]+\.jsonl$/i.test(name) && !/^agent-/i.test(name),
  'gemini-native': name => name === '.project_root' || /^session-[\w.-]+\.jsonl?$/i.test(name),
  pi: name => /^[\w-]+\.jsonl$/i.test(name) && !/^agent-/i.test(name),
}

function defaultState() {
  return {
    enabled: false,
    autoRemember: false,
    sources: [],
    idleMinutes: DEFAULT_IDLE_MINUTES,
    lastScanAt: null,
    lastChangeAt: null,
    lastOrganizedAt: null,
    addedCandidates: 0,
    revision: 1,
    fileMarks: {},
    baselinedSources: [],
    cursors: {},
  }
}

function loadState(db) {
  const row = db.prepare('SELECT value_json FROM sync_settings WHERE key=?').get(SETTINGS_KEY)
  if (!row) return defaultState()
  try {
    const parsed = JSON.parse(row.value_json)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return defaultState()
    const validSources = Array.isArray(parsed.sources)
      ? [...new Set(parsed.sources.filter(s => allSources.includes(s)))]
      : []
    const idleMinutes = Number.isSafeInteger(parsed.idleMinutes) && parsed.idleMinutes >= 1 && parsed.idleMinutes <= 1440
      ? parsed.idleMinutes
      : DEFAULT_IDLE_MINUTES
    const baselined = Array.isArray(parsed.baselinedSources)
      ? [...new Set(parsed.baselinedSources.filter(s => allSources.includes(s)))]
      : []
    return {
      enabled: parsed.enabled === true && validSources.length > 0,
      autoRemember: parsed.autoRemember === true,
      sources: validSources,
      idleMinutes,
      lastScanAt: typeof parsed.lastScanAt === 'string' ? parsed.lastScanAt : null,
      lastChangeAt: typeof parsed.lastChangeAt === 'string' ? parsed.lastChangeAt : null,
      lastOrganizedAt: typeof parsed.lastOrganizedAt === 'string' ? parsed.lastOrganizedAt : null,
      addedCandidates: Number.isSafeInteger(parsed.addedCandidates) && parsed.addedCandidates >= 0 ? parsed.addedCandidates : 0,
      revision: Number.isSafeInteger(parsed.revision) && parsed.revision >= 1 ? parsed.revision : 1,
      fileMarks: parsed.fileMarks && typeof parsed.fileMarks === 'object' && !Array.isArray(parsed.fileMarks) ? parsed.fileMarks : {},
      baselinedSources: baselined,
      cursors: parsed.cursors && typeof parsed.cursors === 'object' && !Array.isArray(parsed.cursors) ? parsed.cursors : {},
    }
  } catch {
    return defaultState()
  }
}

function pendingKey(sessionId) {
  return `${PENDING_PREFIX}${sessionId}`
}

function hasPending(cursor) {
  return Boolean(cursor?.pendingOverflow === true || (Array.isArray(cursor?.pendingMessageIds) && cursor.pendingMessageIds.length > 0))
}

function saveState(db, state, { overflowWrites = null, overflowDeletes = null } = {}) {
  // Keep cursor map bounded while preserving all pending sessions first.
  const entries = Object.entries(state.cursors)
  if (entries.length > MAX_CURSORS) {
    const pending = []
    const clean = []
    for (const entry of entries) {
      if (hasPending(entry[1])) pending.push(entry)
      else clean.push(entry)
    }
    clean.sort(([, a], [, b]) => String(b?.changedAt || '').localeCompare(String(a?.changedAt || '')))
    state.cursors = Object.fromEntries([...pending, ...clean.slice(0, Math.max(0, MAX_CURSORS - pending.length))])
  }
  transaction(db, () => {
    if (overflowWrites) {
      const upsert = db.prepare(`INSERT INTO sync_settings(key,value_json,updated_at) VALUES(?,?,?)
        ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json,updated_at=excluded.updated_at`)
      const stamp = now()
      for (const [sessionId, ids] of overflowWrites) {
        upsert.run(pendingKey(sessionId), JSON.stringify(ids), stamp)
      }
    }
    if (overflowDeletes) {
      const remove = db.prepare('DELETE FROM sync_settings WHERE key=?')
      for (const sessionId of overflowDeletes) remove.run(pendingKey(sessionId))
    }
    db.prepare(`INSERT INTO sync_settings(key,value_json,updated_at) VALUES(?,?,?)
      ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json,updated_at=excluded.updated_at`)
      .run(SETTINGS_KEY, JSON.stringify(state), now())
  })
}

async function statEntry(filePath) {
  try {
    const info = await lstat(filePath)
    if (!info.isFile() || info.isSymbolicLink()) return null
    return [info.size, Math.floor(info.mtimeMs), Math.floor(info.ctimeMs)]
  } catch {
    return null
  }
}

async function walkDir(dir, source, out, rel = '', depth = 0) {
  if (depth > 4) return
  let entries
  try { entries = await readdir(dir, { withFileTypes: true }) }
  catch { return }
  const matcher = MATCH_FILES[source]
  for (const entry of entries) {
    if (SENSITIVE_NAME.test(entry.name)) continue
    const full = join(dir, entry.name)
    const nextRel = rel ? `${rel}/${entry.name}` : entry.name
    if (entry.isDirectory()) {
      if (source === 'alma-md') continue
      if (['cline','roo-code','copilot-cli'].includes(source) && depth >= 1) continue
      if (source === 'cursor' && (depth === 1 && entry.name !== 'agent-transcripts' || depth >= 3 || entry.name === 'subagents')) continue
      if (source === 'vscode-copilot' && (depth === 1 && entry.name !== 'chatSessions' || depth >= 2)) continue
      if (source === 'gemini-native' && depth === 1 && entry.name !== 'chats') continue
      if (['claude-code', 'pi'].includes(source) && depth >= 1) continue
      await walkDir(full, source, out, nextRel, depth + 1)
    } else if (entry.isFile() && matcher?.(entry.name)) {
      if (source === 'cursor' && depth < 2) continue
      if (source === 'vscode-copilot' && !(depth === 2 || (depth === 1 && entry.name === 'workspace.json'))) continue
      const meta = await statEntry(full)
      if (meta) out.push([nextRel, ...meta])
    }
  }
}

async function sourceFingerprint(source, targetPath) {
  if (!targetPath || typeof targetPath !== 'string') return 'missing'
  try {
    const info = await lstat(targetPath)
    if (info.isSymbolicLink()) return 'unsafe'
    if (directorySources.has(source)) {
      if (!info.isDirectory()) return 'unsafe'
      const rows = []
      await walkDir(targetPath, source, rows)
      rows.sort((a, b) => a[0].localeCompare(b[0]))
      return hash(JSON.stringify(rows))
    }
    if (!info.isFile()) return 'unsafe'
    const main = [info.size, Math.floor(info.mtimeMs), Math.floor(info.ctimeMs)]
    const wal = await statEntry(targetPath + '-wal')
    const shm = await statEntry(targetPath + '-shm')
    return hash(JSON.stringify([main, wal, shm]))
  } catch (err) {
    if (err?.code === 'ENOENT') return 'missing'
    return 'error'
  }
}

function validateConfig(body) {
  check(body && typeof body === 'object' && !Array.isArray(body), '采集配置无效')
  const allowed = ['enabled', 'sources', 'idleMinutes', 'autoRemember']
  check(Object.keys(body).every(k => allowed.includes(k)), '采集配置包含未知字段')
  check(typeof body.enabled === 'boolean', '请指定自动采集开关')
  check(body.autoRemember === undefined || typeof body.autoRemember === 'boolean', '请指定是否自动记住项目决定')
  check(Array.isArray(body.sources), '来源列表格式无效')
  const selected = [...new Set(body.sources)]
  check(selected.every(s => typeof s === 'string' && allSources.includes(s)), '包含未知来源')
  check(!body.enabled || selected.length > 0, '启用自动采集前请至少选择一个来源')
  const idleMinutes = body.idleMinutes === undefined ? DEFAULT_IDLE_MINUTES : body.idleMinutes
  check(Number.isSafeInteger(idleMinutes) && idleMinutes >= 1 && idleMinutes <= 1440, '空闲分钟数须为 1 至 1440 的整数')
  return { enabled: body.enabled, sources: selected, idleMinutes, autoRemember:body.autoRemember }
}

export function createContinuity({
  db,
  paths = sourcePaths({ includeOptional: true }),
  service,
  pollMs = 5000,
  debounceMs = 1500,
  clock = Date.now,
  onChange = null,
  onStage = null,
} = {}) {
  let state = loadState(db)
  let running = false
  let lastError = null
  let lastCheckedAt = null
  let codexFiles = new Map()
  let stopped = false
  let started = false
  let pollTimer = null
  let debounceTimer = null
  let activeWork = null
  let refreshWork = null
  const pendingChangedSources = new Set()
  const watchers = new Map()

  const isoNow = () => new Date(clock()).toISOString()
  const readRemembered = db.prepare('SELECT value_json FROM sync_settings WHERE key=?')
  const addRemembered = db.prepare(`INSERT INTO sync_settings(key,value_json,updated_at) VALUES(?,?,?)
    ON CONFLICT(key) DO UPDATE SET value_json=value_json+excluded.value_json,updated_at=excluded.updated_at`)

  function remember(sessionId, messageIds) {
    const capturedIds = new Set()
    const added = captureDecisions(db, { sessionId, messageIds, service, capturedIds })
    if (added) addRemembered.run(REMEMBERED_KEY, String(added), isoNow())
    return { added, capturedIds }
  }

  function sessionSource(sessionId) {
    const row = db.prepare('SELECT source FROM sessions WHERE id=?').get(sessionId)
    if (row?.source) return row.source
    const sep = sessionId.indexOf(':')
    return sep > 0 ? sessionId.slice(0, sep) : null
  }

  function pendingStatus() {
    const allowedSources = new Set(state.sources)
    let pendingSessions = 0
    let earliest = Infinity
    for (const [sessionId, cursor] of Object.entries(state.cursors)) {
      if (!hasPending(cursor) || !allowedSources.has(sessionSource(sessionId))) continue
      pendingSessions++
      const changed = Date.parse(cursor.changedAt)
      if (Number.isFinite(changed)) earliest = Math.min(earliest, changed + state.idleMinutes * 60_000)
    }
    const nextOrganizeAt = state.enabled && Number.isFinite(earliest) ? new Date(earliest).toISOString() : null
    return { pendingSessions, nextOrganizeAt }
  }

  function readOverflowIds(sessionId) {
    const row = db.prepare('SELECT value_json FROM sync_settings WHERE key=?').get(pendingKey(sessionId))
    if (!row) return []
    try {
      const parsed = JSON.parse(row.value_json)
      return Array.isArray(parsed) ? parsed.filter(id => typeof id === 'string') : []
    } catch {
      return []
    }
  }

  function getPendingIds(sessionId, cursor) {
    const inline = Array.isArray(cursor?.pendingMessageIds) ? cursor.pendingMessageIds : []
    if (cursor?.pendingOverflow !== true) return inline
    const overflow = readOverflowIds(sessionId)
    if (!inline.length) return overflow
    return [...new Set([...overflow, ...inline])]
  }

  function status() {
    return {
      enabled: Boolean(state.enabled),
      autoRemember: state.autoRemember,
      rememberedDecisions: Number(readRemembered.get(REMEMBERED_KEY)?.value_json ?? 0),
      sources: [...state.sources],
      idleMinutes: state.idleMinutes,
      lastScanAt: state.lastScanAt,
      lastChangeAt: state.lastChangeAt,
      lastOrganizedAt: state.lastOrganizedAt,
      ...pendingStatus(),
      pollMs,
      debounceMs,
      lastCheckedAt,
      running,
      lastError,
      addedCandidates: state.addedCandidates,
      revision: state.revision,
    }
  }

  function closeWatchers() {
    for (const watcher of watchers.values()) {
      try { watcher.close() } catch { /* ignore */ }
    }
    watchers.clear()
  }

  function clearTimers() {
    if (pollTimer) { clearInterval(pollTimer); pollTimer = null }
    if (debounceTimer) { clearTimeout(debounceTimer); debounceTimer = null }
  }

  function setupWatchers() {
    closeWatchers()
    if (!state.enabled || stopped) return
    for (const source of state.sources) {
      const target = paths[source]
      if (!target) continue
      try {
        const recursive = directorySources.has(source) && ['win32', 'darwin'].includes(process.platform)
        const w = watch(target, { recursive, persistent: false }, () => {
          if (stopped || !state.enabled) return
          pendingChangedSources.add(source)
          scheduleDebouncedScan()
        })
        w.on('error', () => { /* stat polling remains active as fallback */ })
        w.unref?.()
        watchers.set(source, w)
      } catch {
        // Source directory or file may not exist yet; periodic stat polling handles discovery.
      }
    }
  }

  function scheduleDebouncedScan() {
    if (stopped || !state.enabled || debounceTimer) return
    debounceTimer = setTimeout(() => {
      if (stopped || !state.enabled) return
      void enqueue(() => {
        debounceTimer = null
        if (stopped || !state.enabled) return
        const targets = [...pendingChangedSources]
        pendingChangedSources.clear()
        if (!targets.length) return
        return performScan({ selected: targets, force: false })
      }).catch(() => {})
    }, debounceMs)
    debounceTimer.unref?.()
  }

  function enqueue(fn) {
    if (stopped) return Promise.resolve()
    const run = async () => {
      running = true
      try {
        return await fn()
      } catch (err) {
        lastError = redact(err?.publicMessage || '持续采集或整理失败，将在下次周期重试')
        throw err
      } finally {
        running = false
      }
    }
    const next = (activeWork || Promise.resolve()).then(run)
    const clear = () => { if (activeWork === settled) activeWork = null }
    const settled = next.then(clear, clear)
    activeWork = settled
    return next
  }

  function seedExistingCursors(selected) {
    const placeholders = selected.map(() => '?').join(',')
    if (!placeholders) return
    const rows = db.prepare(`SELECT id, content_hash FROM sessions WHERE source IN (${placeholders})`).all(...selected)
    for (const row of rows) {
      if (!state.cursors[row.id]) {
        state.cursors[row.id] = {
          contentHash: row.content_hash,
          organizedHash: row.content_hash,
          changedAt: null,
          pendingMessageIds: [],
        }
      }
    }
  }

  async function ingest(selected, onSessionChange, force = false, onNewMessages) {
    // Only keep metadata from successful runs in this process. A manual scan
    // or the first change after restart reads every file to rebuild the cache.
    const codexCache = selected.includes('codex')
      ? { previous: force ? new Map() : codexFiles, next: new Map() }
      : undefined
    const runs = await syncSources(db, { paths, selected, extractMarkdown: false, onSessionChange, codexCache, onNewMessages })
    if (codexCache) {
      const run = runs.find(item => item.source === 'codex')
      codexFiles = run.status === 'healthy' ? codexCache.next : new Map()
    }
    return runs
  }

  async function performScan({ selected = state.sources, force = false } = {}) {
    if (!state.enabled || !selected.length) return { changed: 0, baselined: 0 }
    const authorized = [...new Set(selected.filter(s => state.sources.includes(s)))]
    if (!authorized.length) return { changed: 0, baselined: 0 }

    const toBaseline = []
    const toScan = []
    for (const source of authorized) {
      if (!state.baselinedSources.includes(source)) toBaseline.push(source)
      else toScan.push(source)
    }

    const scanTime = isoNow()
    let sessionChanges = 0
    let baselinedCount = 0
    let scanError = null
    const overflowWrites = new Map()
    const overflowDeletes = new Set()

    // Baseline each newly authorized source before incremental scans can turn existing disk history into candidates.
    for (const source of toBaseline) {
      seedExistingCursors([source])
      const fp = await sourceFingerprint(source, paths[source])
      if (fp === 'missing') {
        state.fileMarks[source] = 'missing'
        state.baselinedSources.push(source)
        baselinedCount++
        saveState(db, state)
        continue
      }
      if (fp === 'unsafe' || fp === 'error') {
        if (fp === 'unsafe') state.fileMarks[source] = 'unsafe'
        else delete state.fileMarks[source]
        scanError = scanError || (fp === 'unsafe' ? '来源路径类型不安全，已跳过基线建立' : '读取来源状态失败，将在下次周期重试')
        saveState(db, state)
        continue
      }
      let baselineIngested = 0
      const onBaselineChange = (_src, change) => {
        baselineIngested++
        const prev = state.cursors[change.id]
        if (hasPending(prev)) {
          state.cursors[change.id] = { ...prev, contentHash: change.content_hash }
          return
        }
        state.cursors[change.id] = {
          contentHash: change.content_hash,
          organizedHash: prev?.organizedHash ?? change.content_hash,
          changedAt: null,
          pendingMessageIds: [],
        }
      }
      const runs = await ingest([source], onBaselineChange, true)
      const run = runs[0]
      if (baselineIngested > 0) state.revision++
      if (run?.status === 'error' || run?.retryImport) {
        scanError = scanError || '来源基线建立失败，将在下次周期重试'
        saveState(db, state)
        continue
      }
      state.fileMarks[source] = fp
      state.baselinedSources.push(source)
      state.lastScanAt = scanTime
      baselinedCount++
      saveState(db, state)
    }

    const nextMarks = {}
    const dirty = []
    for (const source of toScan) {
      const fp = await sourceFingerprint(source, paths[source])
      nextMarks[source] = fp
      if (force || state.fileMarks[source] !== fp) dirty.push(source)
    }
    if (dirty.length) {
      let remembered = 0
      const onSessionChange = (_source, change) => {
        remembered += change.captured?.added ?? 0
        const prev = state.cursors[change.id]
        const existingIds = overflowWrites.get(change.id) ?? getPendingIds(change.id, prev)
        const remaining = change.new_message_ids.filter(id => !change.captured?.capturedIds.has(id))
        const mergedIds = [...new Set([...existingIds, ...remaining])]
        if (change.new_message_ids.length) {
          state.lastChangeAt = isoNow()
          sessionChanges++
        }
        if (mergedIds.length > 0) {
          const changedAt = change.new_message_ids?.length ? isoNow() : prev.changedAt
          if (mergedIds.length > INLINE_PENDING_LIMIT) {
            overflowWrites.set(change.id, mergedIds)
            overflowDeletes.delete(change.id)
            state.cursors[change.id] = {
              contentHash: change.content_hash,
              organizedHash: prev?.organizedHash ?? null,
              changedAt,
              pendingMessageIds: [],
              pendingOverflow: true,
              pendingCount: mergedIds.length,
            }
          } else {
            overflowWrites.delete(change.id)
            if (prev?.pendingOverflow === true) overflowDeletes.add(change.id)
            state.cursors[change.id] = {
              contentHash: change.content_hash,
              organizedHash: prev?.organizedHash ?? null,
              changedAt,
              pendingMessageIds: mergedIds,
            }
          }
        } else {
          state.cursors[change.id] = {
            contentHash: change.content_hash,
            organizedHash: prev?.organizedHash ?? change.content_hash,
            changedAt: prev?.changedAt ?? null,
            pendingMessageIds: [],
          }
        }
      }

      const runs = await ingest(dirty, onSessionChange, force, state.autoRemember ? remember : undefined)
      for (const source of dirty) {
        const run = runs.find(r => r.source === source)
        if ((run?.status === 'error' || run?.retryImport) && nextMarks[source] !== 'unsafe') {
          scanError = scanError || '部分来源扫描失败，将在下次周期重试'
          continue
        }
        state.fileMarks[source] = nextMarks[source]
      }
      state.lastScanAt = scanTime
      if (runs.some(run => run.added || run.updated)) state.revision++
      saveState(db, state, { overflowWrites, overflowDeletes })
      if (remembered > 0) {
        try { onChange?.() } catch { /* Paired devices also poll for committed changes. */ }
      }
    }

    lastCheckedAt = isoNow()
    lastError = scanError ? redact(scanError) : null
    return { changed: sessionChanges, baselined: baselinedCount }
  }

  function performOrganize({ all = false } = {}) {
    if (!state.enabled) return { added: 0, processed: 0 }
    const nowMs = clock()
    const idleMs = state.idleMinutes * 60_000
    const allowedSources = new Set(state.sources)
    let totalAdded = 0
    let processed = 0
    let firstError = null
    const overflowDeletes = new Set()
    const prevOrganizedAt = state.lastOrganizedAt
    const prevAddedCandidates = state.addedCandidates
    const prevRevision = state.revision
    const rollbackCursors = []
    try {
      transaction(db, () => {
        for (const [sessionId, cursor] of Object.entries(state.cursors)) {
          if (!hasPending(cursor)) continue
          if (!allowedSources.has(sessionSource(sessionId))) continue
          const changedMs = cursor.changedAt ? Date.parse(cursor.changedAt) : 0
          if (!all && (!Number.isFinite(changedMs) || nowMs - changedMs < idleMs)) continue
          const ids = getPendingIds(sessionId, cursor)
          if (!ids.length) {
            rollbackCursors.push([sessionId, cursor])
            state.cursors[sessionId] = {
              contentHash: cursor.contentHash,
              organizedHash: cursor.contentHash,
              changedAt: cursor.changedAt,
              pendingMessageIds: [],
            }
            overflowDeletes.add(sessionId)
            continue
          }
          db.exec('SAVEPOINT continuity_org')
          try {
            const result = extractSessionMessages(db, {
              sessionId,
              messageIds: ids,
              service,
              reason: '阶段整理离线提取，待人工审核',
            })
            if (onStage) onStage({ sessionId, messageIds: [...ids] })
            db.exec('RELEASE continuity_org')
            rollbackCursors.push([sessionId, cursor])
            state.cursors[sessionId] = {
              contentHash: cursor.contentHash,
              organizedHash: cursor.contentHash,
              changedAt: cursor.changedAt,
              pendingMessageIds: [],
            }
            if (cursor.pendingOverflow === true) overflowDeletes.add(sessionId)
            totalAdded += result.added
            processed++
          } catch (err) {
            db.exec('ROLLBACK TO continuity_org; RELEASE continuity_org')
            if (!firstError) firstError = err
          }
        }
        if (processed > 0 || (all && !firstError) || overflowDeletes.size > 0) {
          if (processed > 0 || (all && !firstError)) state.lastOrganizedAt = isoNow()
          state.addedCandidates += totalAdded
          if (totalAdded > 0) state.revision++
          saveState(db, state, { overflowDeletes })
        }
      })
    } catch (err) {
      for (const [sessionId, cursor] of rollbackCursors) state.cursors[sessionId] = cursor
      state.lastOrganizedAt = prevOrganizedAt
      state.addedCandidates = prevAddedCandidates
      state.revision = prevRevision
      throw err
    }
    if (totalAdded > 0 && onChange) {
      try { onChange() } catch { /* ignore listener notification errors */ }
    }
    if (firstError) throw firstError
    return { added: totalAdded, processed }
  }

  async function pollTick() {
    if (stopped || !state.enabled || running) return
    try {
      await enqueue(async () => {
        await performScan({ selected: state.sources, force: false })
        const { pendingSessions, nextOrganizeAt } = pendingStatus()
        if (pendingSessions && (!nextOrganizeAt || Date.parse(nextOrganizeAt) <= clock())) {
          performOrganize({ all: false })
        }
      })
    } catch {
      // Error already captured in lastError; retry next cycle.
    }
  }

  function refreshForAgent() {
    if (!state.enabled || !state.autoRemember || stopped) return
    if (refreshWork) return refreshWork
    refreshWork = enqueue(async () => {
      if (!state.enabled || !state.autoRemember || stopped) return
      // A newly started tool can make its own transcript dirty before the one
      // holding the decision. Check every authorized source, with known changes first.
      const changed = [...pendingChangedSources]
      pendingChangedSources.clear()
      // Import notified files first so a slow directory scan in a different
      // source cannot consume the entire session-start timeout.
      if (changed.length) await performScan({selected:changed})
      const changedError = changed.length && lastError
      await performScan({selected:state.sources.filter(source => !changed.includes(source))})
      if (changedError) lastError = changedError
    }).finally(() => { refreshWork = null })
    return refreshWork
  }

  function startTimers() {
    clearTimers()
    if (!state.enabled || stopped) return
    setupWatchers()
    pollTimer = setInterval(() => { void pollTick() }, pollMs)
    pollTimer.unref?.()
  }

  async function configure(body) {
    const next = validateConfig(body)
    if (!next.enabled) {
      clearTimers()
      closeWatchers()
      pendingChangedSources.clear()
    }
    const result = await enqueue(async () => {
      const resume = !state.enabled && next.enabled
      if (!next.enabled || !next.sources.includes('codex')) codexFiles.clear()
      state.enabled = next.enabled
      state.autoRemember = next.autoRemember ?? state.autoRemember
      state.sources = next.sources
      state.idleMinutes = next.idleMinutes
      lastError = null

      if (!state.enabled) {
        clearTimers()
        closeWatchers()
        pendingChangedSources.clear()
        saveState(db, state)
        return status()
      }

      saveState(db, state)
      const added = next.sources.filter(s => !state.baselinedSources.includes(s))
      if (resume || added.length) await performScan({ selected: resume ? next.sources : added })
      return status()
    })
    if (state.enabled && started && !stopped) startTimers()
    return result ?? status()
  }

  async function run({ action } = {}) {
    check(['scan', 'organize'].includes(action), '不支持的采集操作')
    check(state.enabled, '请先开启自动采集', 409)
    return enqueue(async () => {
      if (action === 'scan') {
        const res = await performScan({ selected: state.sources, force: true })
        return { ...status(), ...res }
      }
      const res = performOrganize({ all: true })
      return { ...status(), ...res }
    })
  }

  async function start() {
    stopped = false
    started = true
    if (!state.enabled) return
    startTimers()
    await pollTick()
  }

  async function stop() {
    stopped = true
    clearTimers()
    closeWatchers()
    pendingChangedSources.clear()
    if (activeWork) await activeWork.catch(() => {})
  }

  return { status, configure, run, start, stop, refreshForAgent }
}
