import { now } from '../db.js'

// The desktop service owns the import loop. A hook can request a short flush
// without opening the transcripts itself or sending a prompt or workspace path.
const endpointKey = 'agent-refresh'

export function registerRefreshPort(db, port) {
  if (!db.location() || !Number.isInteger(port) || port <= 0 || port > 65535) return
  db.prepare(`INSERT INTO sync_settings(key,value_json,updated_at) VALUES(?,?,?)
    ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json,updated_at=excluded.updated_at
    WHERE value_json<>excluded.value_json`).run(endpointKey, JSON.stringify({port,pid:process.pid}), now())
}

function serviceURL(db) {
  const endpoint = db.prepare('SELECT value_json FROM sync_settings WHERE key=?').get(endpointKey)
  if (!endpoint) return null
  const { port, pid } = JSON.parse(endpoint.value_json)
  if (!Number.isInteger(port) || port <= 0 || port > 65535 || !Number.isSafeInteger(pid) || pid <= 0) return null
  process.kill(pid, 0)
  return 'http://127.0.0.1:' + port + '/api/agents/'
}

export async function refreshBeforeRead(db) {
  try {
    const enabled = db.prepare(`SELECT 1 FROM sync_settings WHERE key='continuity'
      AND json_extract(value_json,'$.enabled')=1 AND json_extract(value_json,'$.autoRemember')=1`).get()
    if (!enabled) return
    const url = serviceURL(db)
    if (!url) return
    const response = await fetch(url + 'refresh', {
      method:'POST', headers:{'Content-Type':'application/json'}, body:'{}',
      signal:AbortSignal.timeout(750), redirect:'error'
    })
    await response.body?.cancel()
  } catch {
    // Older libraries, a stopped service or a slow import can still serve the last snapshot.
  }
}

export async function reportRead(db, client, count) {
  if (!['codex', 'claude', 'gemini'].includes(client)) return
  try {
    const url = serviceURL(db)
    if (!url) return
    const response = await fetch(url + 'read', {
      method:'POST', headers:{'Content-Type':'application/json'},
      body:JSON.stringify({client,count}), signal:AbortSignal.timeout(250), redirect:'error'
    })
    await response.body?.cancel()
  } catch { /* Reporting is optional, including when the desktop service is offline. */ }
}
