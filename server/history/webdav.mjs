import { request as requestHTTP } from 'node:http'
import { request as requestHTTPS } from 'node:https'
import { isIPv4 } from 'node:net'
import { isDeepStrictEqual } from 'node:util'

const DEFAULT_PATH = 'memory-hub.json'
const TIMEOUT_MS = 5_000
const MAX_DOWNLOAD_BYTES = 16 * 1024 * 1024
const CONFIG_FIELDS = ['url', 'path', 'username', 'password']
const CONTROL = /[\u0000-\u001f\u007f]/u

class WebDAVError extends Error {
  constructor(code, message, httpStatus) {
    super(message)
    this.code = `WEBDAV_${code}`
    if (httpStatus !== undefined) this.http_status = httpStatus
  }
}

function endpointFor({ url, path }) {
  const resource = path || DEFAULT_PATH
  if (CONTROL.test(resource) || /[\\?#]/u.test(resource) || resource.startsWith('//') ||
      /^[a-z][a-z0-9+.-]*:/iu.test(resource)) {
    throw new WebDAVError('INVALID_CONFIG', 'WebDAV path must name a file on the configured server')
  }
  if (!url) return null

  const base = URL.parse(url)
  const authority = /^https?:\/\/([^/]+)/iu.exec(url)?.[1]
  if (!base || !authority || authority.includes('@') || base.username || base.password ||
      CONTROL.test(url) || /[\\?#]/u.test(url)) {
    throw new WebDAVError('INVALID_CONFIG', 'WebDAV URL must omit credentials, query and fragment')
  }
  const host = base.hostname
  const loopback = isIPv4(host) && host.startsWith('127.')
  if (base.protocol !== 'https:' && !(base.protocol === 'http:' && loopback)) {
    throw new WebDAVError('INVALID_CONFIG', 'WebDAV requires HTTPS or loopback HTTP')
  }

  if (!base.pathname.endsWith('/')) base.pathname += '/'
  const endpoint = URL.parse(resource, base)
  if (!endpoint || endpoint.origin !== base.origin || endpoint.pathname.endsWith('/')) {
    throw new WebDAVError('INVALID_CONFIG', 'WebDAV path must name a file on the configured server')
  }
  return endpoint
}

function validateCredentials({ username, password }) {
  if (username.includes(':') || CONTROL.test(username) || CONTROL.test(password)) {
    throw new WebDAVError('INVALID_CONFIG', 'Invalid WebDAV Basic authentication credentials')
  }
}

function isBundle(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function recordsById(rows = []) {
  if (!Array.isArray(rows)) return null
  const records = new Map()
  for (const row of rows) {
    if (!isBundle(row) || typeof row.id !== 'string' || records.has(row.id)) return null
    records.set(row.id, row)
  }
  return records
}

function includesAncestor(revisions, memory, ancestor) {
  const pending = [memory.current_rev_id]
  const visited = new Set()
  while (pending.length) {
    const id = pending.pop()
    if (id === ancestor) return true
    if (visited.has(id)) continue
    visited.add(id)
    const revision = revisions.get(id)
    if (revision?.memory_id === memory.id) pending.push(revision.parent_rev_id, revision.merge_parent_id)
  }
  return false
}

function projectList(value) {
  if (typeof value !== 'string') return null
  try {
    const items = JSON.parse(value)
    return Array.isArray(items) && items.every(item => typeof item === 'string') ? items : null
  } catch {
    return null
  }
}

function preservesProject(current, previous) {
  if (!current) return false
  // Each database creates its own inbox. Import unions the three lists
  // in local-first order, while all other project data must match.
  const comparable = { ...current }
  for (const field of ['created_at', 'updated_at']) {
    if (Object.hasOwn(current, field)) comparable[field] = previous[field]
  }
  for (const field of ['root_paths_json', 'devices_json', 'aliases_json']) {
    if (!Object.hasOwn(previous, field) && !Object.hasOwn(current, field)) continue
    const remote = projectList(previous[field])
    const local = projectList(current[field])
    if (!remote || !local) return false
    const retained = new Set(local)
    if (!remote.every(item => retained.has(item))) return false
    comparable[field] = previous[field]
  }
  return isDeepStrictEqual(comparable, previous)
}

function preservesRemote(outgoing, remote) {
  if (outgoing.format !== remote.format || outgoing.version !== remote.version) return false
  const memories = recordsById(outgoing.memories)
  const revisions = recordsById(outgoing.memory_revisions)
  const remoteMemories = recordsById(remote.memories)
  const remoteRevisions = recordsById(remote.memory_revisions)
  if (!memories || !revisions || !remoteMemories || !remoteRevisions) return false

  for (const [id, previous] of remoteRevisions) {
    const current = revisions.get(id)
    // Revision numbers reflect local append order and can differ between devices.
    if (!current || !isDeepStrictEqual({ ...current, rev_no: 0 }, { ...previous, rev_no: 0 })) return false
  }
  for (const [id, previous] of remoteMemories) {
    const current = memories.get(id)
    if (!current || current.project_id !== previous.project_id || current.scope !== previous.scope ||
        remoteRevisions.get(previous.current_rev_id)?.memory_id !== id ||
        !includesAncestor(revisions, current, previous.current_rev_id)) return false
  }
  // The import preview counters cover memories. Also protect project and conflict records.
  for (const [group, preserves] of [['projects', preservesProject], ['memory_conflicts', isDeepStrictEqual]]) {
    const existing = recordsById(remote[group])
    const exported = recordsById(outgoing[group])
    if (!existing || !exported) return false
    for (const [id, record] of existing) {
      if (!preserves(exported.get(id), record)) return false
    }
  }
  return true
}

function downloadLimit() {
  return new WebDAVError('DOWNLOAD_LIMIT', 'WebDAV bundle exceeds the 16 MiB download limit')
}

async function readBundle(response) {
  if (Number(response.headers['content-length']) > MAX_DOWNLOAD_BYTES) throw downloadLimit()

  const chunks = []
  let size = 0
  for await (const chunk of response) {
    size += chunk.length
    if (size > MAX_DOWNLOAD_BYTES) throw downloadLimit()
    chunks.push(chunk)
  }

  let json, bundle
  try {
    json = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, size))
    bundle = JSON.parse(json)
  } catch {
    throw new WebDAVError('INVALID_BUNDLE', 'WebDAV response is not a valid JSON bundle')
  }
  if (!isBundle(bundle)) throw new WebDAVError('INVALID_BUNDLE', 'WebDAV bundle must be a JSON object')
  const tags = response.headersDistinct.etag
  const etag = tags?.length === 1 && /^"[\x21\x23-\x7e\x80-\xff]*"$/u.test(tags[0]) ? tags[0] : undefined
  return { bundle, etag, json }
}

function checkStatus(method, status, etag) {
  if (status >= 300 && status < 400) {
    throw new WebDAVError('REDIRECT', 'WebDAV redirects are disabled', status)
  }
  if (method === 'PUT' && status === 412) {
    const message = etag
      ? 'WebDAV bundle changed since the last pull'
      : 'WebDAV bundle already exists at this path'
    throw new WebDAVError('CONFLICT', message, status)
  }
  if (status < 200 || status >= 300 || (method === 'GET' && status !== 200)) {
    throw new WebDAVError('HTTP_ERROR', `WebDAV ${method} returned HTTP ${status}`, status)
  }
}

function request({ url, username, password }, method, body, etag) {
  const signal = AbortSignal.timeout(TIMEOUT_MS)
  const https = url.protocol === 'https:'
  const send = https ? requestHTTPS : requestHTTP
  const headers = {}
  if (username || password) {
    headers.authorization = `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`
  }
  if (method === 'GET') headers['accept-encoding'] = 'identity'
  if (method === 'PUT') {
    headers['content-type'] = 'application/json'
    headers['content-length'] = Buffer.byteLength(body)
    if (etag) headers['if-match'] = etag
    else headers['if-none-match'] = '*'
  }
  const options = { method, headers, signal, agent: false }
  if (https) options.rejectUnauthorized = true

  function transportError() {
    return signal.aborted
      ? new WebDAVError('TIMEOUT', 'WebDAV request timed out')
      : new WebDAVError('NETWORK_ERROR', 'WebDAV request failed')
  }

  return new Promise((resolve, reject) => {
    try {
      const req = send(url, options, async response => {
        try {
          const status = response.statusCode
          checkStatus(method, status, etag)
          resolve(method === 'GET' ? await readBundle(response) : { ok: true, status })
        } catch (error) {
          reject(error instanceof WebDAVError ? error : transportError())
        } finally {
          if (!response.complete) response.destroy()
        }
      })
      req.once('error', () => reject(transportError()))
      req.once('upgrade', (response, socket) => {
        socket.destroy()
        reject(new WebDAVError('HTTP_ERROR', 'WebDAV protocol upgrades are disabled', response.statusCode))
      })
      req.end(body)
    } catch {
      reject(transportError())
    }
  })
}

export function createWebDAV({ exportBundle, previewBundle }) {
  let config = {
    url: process.env.MEMORY_HUB_WEBDAV_URL?.trim() ?? '',
    path: process.env.MEMORY_HUB_WEBDAV_PATH?.trim() ?? '',
    username: process.env.MEMORY_HUB_WEBDAV_USERNAME ?? '',
    password: process.env.MEMORY_HUB_WEBDAV_PASSWORD ?? '',
  }
  let endpoint
  let latestPull
  try {
    validateCredentials(config)
    endpoint = endpointFor(config)
  } catch (error) {
    if (!(error instanceof WebDAVError)) throw error
    // Invalid environment settings must leave local bundle operations available.
  }

  function status() {
    return { configured: Boolean(endpoint), has_password: Boolean(config.password) }
  }

  function configure(input) {
    if (!isBundle(input)) throw new WebDAVError('INVALID_CONFIG', 'WebDAV settings must be an object')
    const changes = {}
    for (const field of CONFIG_FIELDS) {
      if (!Object.hasOwn(input, field) || input[field] === undefined) continue
      if (typeof input[field] !== 'string') {
        throw new WebDAVError('INVALID_CONFIG', 'WebDAV settings must be strings')
      }
      changes[field] = field === 'url' || field === 'path' ? input[field].trim() : input[field]
    }
    const next = { ...config, ...changes }
    const destination = endpointFor(next)
    if (config.url && config.url !== next.url && (!endpoint || endpoint.origin !== destination?.origin)) {
      next.username = changes.username ?? ''
      next.password = changes.password ?? ''
    }
    if (next.username !== config.username && changes.password === undefined) next.password = ''
    validateCredentials(next)
    if (destination?.href !== endpoint?.href || next.username !== config.username || next.password !== config.password) {
      endpoint = destination
      latestPull = undefined
    }
    config = next
    return status()
  }

  function connection() {
    if (!endpoint) {
      if (config.url) throw new WebDAVError('INVALID_CONFIG', 'WebDAV configuration is invalid')
      throw new WebDAVError('UNCONFIGURED', 'WebDAV is not configured')
    }
    return { url: endpoint, username: config.username, password: config.password }
  }

  async function test() {
    const target = connection()
    target.url = new URL('.', target.url)
    return request(target, 'OPTIONS')
  }

  async function push() {
    const target = connection()
    let body
    try {
      const bundle = await exportBundle()
      if (isBundle(bundle)) body = JSON.stringify(bundle)
    } catch {
      throw new WebDAVError('EXPORT_FAILED', 'WebDAV bundle export failed')
    }
    if (!body?.startsWith('{')) {
      throw new WebDAVError('EXPORT_FAILED', 'WebDAV export must produce a JSON object')
    }
    const observation = endpoint === target.url ? latestPull : undefined
    const baseline = observation?.baseline
    const etag = baseline && preservesRemote(JSON.parse(body), JSON.parse(baseline.json)) ? baseline.etag : undefined
    try {
      return await request(target, 'PUT', body, etag)
    } finally {
      if (latestPull === observation) latestPull = undefined
    }
  }

  async function pull() {
    const target = connection()
    const observation = {}
    latestPull = observation
    const { bundle, etag, json } = await request(target, 'GET')
    const memoryCount = Array.isArray(bundle.memories) ? bundle.memories.length : undefined
    try {
      const preview = await previewBundle(bundle)
      if (etag && latestPull === observation && memoryCount !== undefined &&
          preview?.added === 0 && preview.updated === 0 && preview.conflicts === 0 && preview.skipped === memoryCount) {
        observation.baseline = { etag, json }
      }
      return { bundle, preview }
    } catch {
      throw new WebDAVError('PREVIEW_FAILED', 'WebDAV bundle preview failed')
    }
  }

  return { status, configure, test, push, pull }
}
