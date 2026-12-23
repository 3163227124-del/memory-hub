import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { beforeEach, test } from 'node:test'
import { inspect } from 'node:util'
import { openDb } from '../server/db.js'
import { createWebDAV } from '../server/history/webdav.mjs'
import { createVersioning } from '../server/versioning.mjs'

const username = 'mock-dav-user'
const password = 'mock-dav:密码'
const authorization = `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`
const localBundle = { memories: [{ id: 'm1', title: '项目记忆', current_rev_id: 'local-rev' }] }
const remoteBundle = { memories: [{ id: 'm1', title: '另一条分叉', current_rev_id: 'remote-rev' }] }
const pulledBundle = {
  format: 'memory-hub', version: 1,
  projects: [{ id: 'p1', name: '设备项目' }],
  memories: [{ ...remoteBundle.memories[0], project_id: 'p1', scope: 'project' }],
  memory_revisions: [{ id: 'remote-rev', memory_id: 'm1', rev_no: 1, parent_rev_id: null }],
  memory_conflicts: [{ id: 'c1', status: 'resolved' }],
}
const advancedBundle = {
  ...pulledBundle,
  memories: [{ ...pulledBundle.memories[0], ...localBundle.memories[0] }],
  memory_revisions: [
    ...pulledBundle.memory_revisions,
    { id: 'local-rev', memory_id: 'm1', rev_no: 2, parent_rev_id: 'remote-rev' },
  ],
}
const knownPreview = { added: 0, updated: 0, conflicts: 0, skipped: 1 }

beforeEach(t => {
  const original = process.env
  process.env = {}
  t.after(() => { process.env = original })
})

function createClient(callbacks = {}) {
  return createWebDAV({
    exportBundle: () => localBundle,
    previewBundle: () => ({ added: 0, updated: 0, conflicts: 1, skipped: 0 }),
    ...callbacks,
  })
}

async function listen(t, respond) {
  const server = createServer(respond)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    const closed = once(server, 'close')
    server.close()
    server.closeAllConnections()
    return closed
  })
  return `http://127.0.0.1:${server.address().port}`
}

async function mockDAV(t, { collection = '/dav/', file = 'memory-hub.json', bundle, etag } = {}) {
  const state = { stored: bundle && JSON.stringify(bundle), etag, requests: [] }
  let generation = 0
  const url = await listen(t, (req, res) => {
    const { method, url: path, headers } = req
    state.requests.push({ method, path, headers })
    if (method === 'OPTIONS' && path === collection) {
      res.writeHead(204, { dav: '1' }).end()
    } else if (path !== collection + file) {
      res.writeHead(404).end()
    } else if (method === 'PUT') {
      const chunks = []
      req.on('data', chunk => chunks.push(chunk))
      req.on('end', () => {
        const exists = state.stored !== undefined
        if ((headers['if-none-match'] === '*' && exists) ||
            (headers['if-match'] && (!exists || headers['if-match'] !== state.etag))) {
          res.writeHead(412).end()
          return
        }
        state.stored = Buffer.concat(chunks).toString('utf8')
        state.etag = `"mock-${++generation}"`
        res.writeHead(exists ? 204 : 201, { etag: state.etag }).end()
      })
    } else if (method === 'GET' && state.stored !== undefined) {
      res.setHeader('content-type', 'application/octet-stream')
      if (state.etag) res.setHeader('etag', state.etag)
      res.writeHead(200).end(state.stored)
    } else {
      res.writeHead(404).end()
    }
  })
  return { url, state }
}

function safeError(code, httpStatus) {
  return error => {
    assert.equal(error.code, `WEBDAV_${code}`)
    assert.equal(error.http_status, httpStatus)
    assert.equal(error.cause, undefined)
    const output = inspect(error, { showHidden: true })
    for (const sensitive of [username, password, authorization, 'mock-secret-in-url']) {
      assert.ok(!output.includes(sensitive), 'WebDAV error exposed sensitive data')
    }
    return true
  }
}

test('OPTIONS, conditional JSON PUT and GET preview over authenticated loopback', async t => {
  const collection = '/dav/team/sync%20files/'
  const { url, state } = await mockDAV(t, { collection, file: 'bundle.json' })
  const preview = { added: 1, updated: 0, conflicts: 0, skipped: 0 }
  const previewed = []
  const client = createClient({
    async previewBundle(bundle) {
      previewed.push(bundle)
      return preview
    },
  })
  assert.deepEqual(client.status(), { configured: false, has_password: false })
  const settings = client.configure({
    url: `${url}/dav/team`, path: 'sync files/bundle.json', username, password,
  })
  assert.deepEqual(settings, { configured: true, has_password: true })
  assert.deepEqual(client.status(), settings)
  assert.deepEqual(state.requests, [])

  assert.deepEqual(await client.test(), { ok: true, status: 204 })
  assert.deepEqual(await client.push(), { ok: true, status: 201 })
  assert.equal(state.stored, JSON.stringify(localBundle))
  const result = await client.pull()
  assert.deepEqual(result, { bundle: localBundle, preview })
  assert.deepEqual(previewed, [localBundle])
  assert.equal(result.bundle, previewed[0])

  assert.deepEqual(state.requests.map(({ method, path }) => [method, path]), [
    ['OPTIONS', collection], ['PUT', `${collection}bundle.json`], ['GET', `${collection}bundle.json`],
  ])
  for (const { headers } of state.requests) {
    assert.equal(headers.authorization, authorization)
    assert.equal(headers.host, new URL(url).host)
  }
  const put = state.requests[1].headers
  assert.equal(put['content-type'], 'application/json')
  assert.equal(put['if-none-match'], '*')
  assert.equal(Number(put['content-length']), Buffer.byteLength(state.stored))
})

test('reads optional environment settings once and keeps omitted credentials on the same origin', async t => {
  const { url, state } = await mockDAV(t, { collection: '/archive/', file: 'device.json', bundle: remoteBundle })
  Object.assign(process.env, {
    MEMORY_HUB_WEBDAV_URL: `${url}/dav`,
    MEMORY_HUB_WEBDAV_PATH: '/archive/device.json',
    MEMORY_HUB_WEBDAV_USERNAME: username,
    MEMORY_HUB_WEBDAV_PASSWORD: password,
  })
  const client = createClient()
  assert.deepEqual(client.status(), { configured: true, has_password: true })
  delete process.env.MEMORY_HUB_WEBDAV_PASSWORD
  client.configure({ url: `${url}/other-base` })
  assert.deepEqual((await client.pull()).bundle, remoteBundle)
  assert.equal(state.requests[0].headers.authorization, authorization)

  client.configure({ username: 'other-user' })
  assert.deepEqual(client.status(), { configured: true, has_password: false })
  await client.pull()
  assert.equal(state.requests[1].headers.authorization, `Basic ${Buffer.from('other-user:').toString('base64')}`)

  const other = await mockDAV(t, { collection: '/archive/', file: 'device.json', bundle: remoteBundle })
  client.configure({ password })
  client.configure({ url: other.url })
  await client.pull()
  assert.deepEqual(client.status(), { configured: true, has_password: false })
  assert.equal(other.state.requests[0].headers.authorization, undefined)
})

test('unconfigured and invalid environment settings fail safely and allow reconfiguration', async t => {
  const client = createClient()
  await assert.rejects(client.test(), safeError('UNCONFIGURED'))
  await assert.rejects(client.push(), safeError('UNCONFIGURED'))
  await assert.rejects(client.pull(), safeError('UNCONFIGURED'))

  process.env.MEMORY_HUB_WEBDAV_URL = `https://${username}:${password}@example.invalid/`
  const fromEnv = createClient()
  assert.equal(fromEnv.status().configured, false)
  await assert.rejects(fromEnv.test(), safeError('INVALID_CONFIG'))
  const { url } = await mockDAV(t)
  assert.deepEqual(fromEnv.configure({ url: `${url}/dav` }), { configured: true, has_password: false })
  await fromEnv.test()
  assert.deepEqual(fromEnv.configure({ url: '' }), { configured: false, has_password: false })
  await assert.rejects(fromEnv.test(), safeError('UNCONFIGURED'))
})

test('rejects insecure URLs, authority-changing paths and invalid credentials atomically', async t => {
  const { url, state } = await mockDAV(t)
  const client = createClient()
  client.configure({ url: `${url}/dav`, username, password })
  for (const input of [
    { url: 'http://192.168.1.1/dav' },
    { url: 'http://127.example.com/dav' },
    { url: 'http://127.0.0.1.example.invalid/dav' },
    { url: 'http://localhost.example.invalid/dav' },
    { url: 'http://localhost/dav' },
    { url: 'http://[::1]/dav' },
    { url: 'https://127.0.0.1.example.invalid/dav?mock-secret-in-url' },
    { url: `https://example.invalid/#${password}` },
    { url: `http://${username}:${password}@127.0.0.1/dav` },
    { url: 'http://@127.0.0.1/dav' },
    { url: 'file:///dav' },
    { url: 'mock-secret-in-url' },
    { path: '//example.invalid/mock-secret-in-url' },
    { path: 'https://example.invalid/mock-secret-in-url' },
    { path: '\\example.invalid\\mock-secret-in-url' },
    { path: 'bundle.json?mock-secret-in-url' },
    { path: 'nested/' },
    { username: `${username}:invalid` },
    { password: `${password}\r\ninvalid` },
    { password: 123 },
    null,
  ]) {
    assert.throws(() => client.configure(input), safeError('INVALID_CONFIG'))
  }
  assert.deepEqual(client.status(), { configured: true, has_password: true })
  await client.test()
  assert.equal(state.requests[0].headers.authorization, authorization)
  const other = createClient()
  assert.equal(other.configure({ url: 'http://127.42.0.5/dav/' }).configured, true)
  assert.equal(other.configure({ url: 'https://example.invalid/dav/' }).configured, true)
})

test('pull preview does not authorize overwriting an existing remote fork', async t => {
  const { url, state } = await mockDAV(t, { bundle: pulledBundle, etag: '"remote"' })
  const client = createClient({ exportBundle: () => advancedBundle })
  client.configure({ url: `${url}/dav` })
  const result = await client.pull()
  assert.deepEqual(result.bundle, pulledBundle)
  assert.equal(result.preview.conflicts, 1)
  await assert.rejects(client.push(), safeError('CONFLICT', 412))
  assert.equal(state.stored, JSON.stringify(pulledBundle))
  assert.deepEqual(state.requests.map(({ method }) => method), ['GET', 'PUT'])
  assert.equal(state.requests[1].headers['if-none-match'], '*')
  assert.equal(state.requests[1].headers['if-match'], undefined)
})

test('a fully known pull with a strong ETag authorizes a conditional follow-up push', async t => {
  const { url, state } = await mockDAV(t)
  let outgoing = pulledBundle
  const client = createClient({ exportBundle: () => outgoing, previewBundle: () => knownPreview })
  client.configure({ url: `${url}/dav` })
  await client.push()
  outgoing = advancedBundle
  await assert.rejects(client.push(), safeError('CONFLICT', 412))
  assert.equal(state.requests[1].headers['if-none-match'], '*')
  assert.equal(state.stored, JSON.stringify(pulledBundle))

  assert.deepEqual(await client.pull(), { bundle: pulledBundle, preview: knownPreview })
  const previousETag = state.etag
  assert.deepEqual(await client.push(), { ok: true, status: 204 })
  assert.equal(state.requests[3].headers['if-match'], previousETag)
  assert.equal(state.requests[3].headers['if-none-match'], undefined)
  assert.equal(state.stored, JSON.stringify(advancedBundle))
})

test('two independent inboxes can pull, import, edit and push with the strong ETag', async t => {
  const { url, state } = await mockDAV(t)
  function device(name, timestamp) {
    const db = openDb(':memory:')
    t.after(() => db.close())
    // Make the two timestamps distinct even on clocks with coarse resolution.
    db.prepare(`UPDATE projects SET created_at=?, updated_at=?, root_paths_json=?, devices_json=?, aliases_json=?
      WHERE id='inbox'`).run(timestamp, timestamp, JSON.stringify(['/work/' + name]), JSON.stringify([name]), JSON.stringify(['team-' + name]))
    const service = createVersioning(db)
    service.webdav.configure({ url: url + '/dav' })
    return service
  }
  const a = device('A', '2026-01-01T00:00:00.000Z')
  const b = device('B', '2026-01-02T00:00:00.000Z')
  const first = a.create({ project_id: 'inbox', title: '共享结论', content: 'A 初版' })
  assert.equal((await a.webdav.push()).status, 201)
  const etag = state.etag
  const { bundle, preview } = await b.webdav.pull()
  assert.equal(preview.added, 1)
  assert.deepEqual(b.importBundle(bundle, { preview: false }), preview)
  assert.deepEqual((await b.webdav.pull()).preview, knownPreview)
  const next = b.edit(first.id, { content: 'B 修订', expected_rev_id: first.current_rev_id })
  assert.deepEqual(await b.webdav.push(), { ok: true, status: 204 })
  assert.deepEqual(state.requests.map(request => request.method), ['PUT', 'GET', 'GET', 'PUT'])
  const headers = state.requests.at(-1).headers
  assert.equal(headers['if-match'], etag)
  assert.equal(headers['if-none-match'], undefined)
  const saved = JSON.parse(state.stored)
  assert.equal(saved.memories[0].current_rev_id, next.current_rev_id)
  assert.equal(saved.memory_revisions[1].parent_rev_id, first.current_rev_id)
  const [inbox] = saved.projects
  assert.deepEqual(JSON.parse(inbox.root_paths_json), ['/work/B', '/work/A'])
  assert.deepEqual(JSON.parse(inbox.devices_json), ['B', 'A'])
  assert.deepEqual(JSON.parse(inbox.aliases_json), ['team-B', 'team-A'])
  assert.equal(a.importBundle((await a.webdav.pull()).bundle, { preview: false }).updated, 1)
  assert.equal(a.revisions(first.id)[0].id, next.current_rev_id)
})

test('different project fields, missing list entries and malformed lists prevent overwrite', async t => {
  const project = {
    ...pulledBundle.projects[0], description: 'original', git_remote: 'remote', status: 'active',
    root_paths_json: '["/work/A"]', devices_json: '["A"]', aliases_json: '["team-A"]',
  }
  const bundle = { ...pulledBundle, projects: [project] }
  const { url, state } = await mockDAV(t, { bundle, etag: '"known"' })
  let outgoing
  const client = createClient({ exportBundle: () => outgoing, previewBundle: () => knownPreview })
  client.configure({ url: url + '/dav' })
  for (const change of [
    { name: 'renamed' }, { description: '' }, { git_remote: null }, { status: 'archived' },
    { root_paths_json: '["/work/B"]' }, { devices_json: '[]' }, { aliases_json: '["team-B"]' },
    { root_paths_json: 'invalid' }, { devices_json: '{}' }, { aliases_json: '["team-A",1]' },
  ]) {
    outgoing = { ...advancedBundle, projects: [{ ...project, ...change }] }
    await client.pull()
    await assert.rejects(client.push(), safeError('CONFLICT', 412))
    assert.equal(state.requests.at(-1).headers['if-match'], undefined)
    assert.equal(state.requests.at(-1).headers['if-none-match'], '*')
    assert.equal(state.stored, JSON.stringify(bundle))
  }
})

test('a stale strong ETag returns a conflict without a retry or a remote overwrite', async t => {
  const etag = '"previous"'
  const { url, state } = await mockDAV(t, { bundle: pulledBundle, etag })
  const client = createClient({ exportBundle: () => advancedBundle, previewBundle: () => knownPreview })
  client.configure({ url: `${url}/dav` })
  await client.pull()
  state.stored = JSON.stringify(remoteBundle)
  state.etag = '"changed"'

  await assert.rejects(client.push(), safeError('CONFLICT', 412))
  assert.equal(state.requests[1].headers['if-match'], etag)
  assert.deepEqual(state.requests.map(({ method }) => method), ['GET', 'PUT'])
  assert.equal(state.stored, JSON.stringify(remoteBundle))
})

test('missing, weak, malformed and multiple ETags keep pushes create-only', async t => {
  const { url, state } = await mockDAV(t, { bundle: pulledBundle })
  const client = createClient({ exportBundle: () => advancedBundle, previewBundle: () => knownPreview })
  client.configure({ url: `${url}/dav` })
  for (const etag of [undefined, 'W/"weak"', '*', ['"one"', '"two"']]) {
    state.etag = etag
    await client.pull()
    await assert.rejects(client.push(), safeError('CONFLICT', 412))
    const { headers } = state.requests.at(-1)
    assert.equal(headers['if-match'], undefined)
    assert.equal(headers['if-none-match'], '*')
    assert.equal(state.stored, JSON.stringify(pulledBundle))
  }
})

test('an update must preserve the pulled projects, conflicts, revisions and branch ancestry', async t => {
  const { url, state } = await mockDAV(t, { bundle: pulledBundle, etag: '"known"' })
  let outgoing
  const client = createClient({ exportBundle: () => outgoing, previewBundle: () => knownPreview })
  client.configure({ url: `${url}/dav` })
  const newest = advancedBundle.memory_revisions[1]
  for (const candidate of [
    { ...advancedBundle, projects: [] },
    { ...advancedBundle, memory_conflicts: [] },
    { ...advancedBundle, memory_revisions: [newest] },
    { ...advancedBundle, memory_revisions: [...pulledBundle.memory_revisions, { ...newest, parent_rev_id: null }] },
  ]) {
    outgoing = candidate
    const { bundle } = await client.pull()
    bundle.projects.length = 0
    await assert.rejects(client.push(), safeError('CONFLICT', 412))
    const { headers } = state.requests.at(-1)
    assert.equal(headers['if-match'], undefined)
    assert.equal(headers['if-none-match'], '*')
    assert.equal(state.stored, JSON.stringify(pulledBundle))
  }
})

test('changing the configured target invalidates a previously pulled ETag', async t => {
  const resources = { bundle: pulledBundle, etag: '"known"' }
  const first = await mockDAV(t, resources)
  const second = await mockDAV(t, resources)
  const client = createClient({ exportBundle: () => advancedBundle, previewBundle: () => knownPreview })
  client.configure({ url: `${first.url}/dav` })
  await client.pull()
  client.configure({ url: `${second.url}/dav` })
  await assert.rejects(client.push(), safeError('CONFLICT', 412))
  assert.equal(second.state.requests[0].headers['if-match'], undefined)
  assert.equal(second.state.requests[0].headers['if-none-match'], '*')
  assert.equal(second.state.stored, JSON.stringify(pulledBundle))
})

test('concurrent first pushes preserve the single winning bundle', async t => {
  const { url, state } = await mockDAV(t)
  const bundles = [localBundle, remoteBundle]
  const clients = bundles.map(bundle => {
    const client = createClient({ exportBundle: () => bundle })
    client.configure({ url: `${url}/dav` })
    return client
  })
  const outcomes = await Promise.allSettled(clients.map(client => client.push()))
  const winner = outcomes.findIndex(({ status }) => status === 'fulfilled')
  assert.notEqual(winner, -1)
  assert.deepEqual(outcomes[winner].value, { ok: true, status: 201 })
  const loser = outcomes[1 - winner]
  assert.equal(loser.status, 'rejected')
  safeError('CONFLICT', 412)(loser.reason)
  assert.equal(state.stored, JSON.stringify(bundles[winner]))
})

test('all operations reject redirects and keep auth on the configured endpoint', async t => {
  const followed = []
  const redirect = await listen(t, (req, res) => {
    followed.push(req.method)
    res.writeHead(200).end('{}')
  })
  const seen = []
  const url = await listen(t, (req, res) => {
    seen.push(req.headers.authorization)
    res.writeHead(307, { location: `${redirect}/?mock-secret-in-url` }).end(password)
  })
  const client = createClient()
  client.configure({ url, username, password })
  await assert.rejects(client.test(), safeError('REDIRECT', 307))
  await assert.rejects(client.push(), safeError('REDIRECT', 307))
  await assert.rejects(client.pull(), safeError('REDIRECT', 307))
  assert.deepEqual(seen, [authorization, authorization, authorization])
  assert.deepEqual(followed, [])
})

test('HTTP, network, invalid JSON and callback errors are sanitized before reaching callers', async t => {
  let responseStatus = 401
  let responseBody = `${username} ${password} ${authorization}`
  let previewCount = 0
  let requestCount = 0
  const url = await listen(t, (req, res) => {
    requestCount += 1
    if (responseStatus === 0) req.socket.destroy()
    else if (responseStatus === 101) res.writeHead(101, { connection: 'upgrade', upgrade: 'mock' }).end()
    else res.writeHead(responseStatus).end(responseBody)
  })
  const client = createClient({
    exportBundle() { throw new Error(password) },
    async previewBundle() {
      previewCount += 1
      throw new Error(password)
    },
  })
  client.configure({ url, username, password })
  await assert.rejects(client.push(), safeError('EXPORT_FAILED'))
  assert.equal(requestCount, 0)
  await assert.rejects(client.test(), safeError('HTTP_ERROR', 401))
  responseStatus = 404
  await assert.rejects(client.pull(), safeError('HTTP_ERROR', 404))
  responseStatus = 206
  await assert.rejects(client.pull(), safeError('HTTP_ERROR', 206))
  responseStatus = 101
  await assert.rejects(client.pull(), safeError('HTTP_ERROR', 101))
  responseStatus = 0
  await assert.rejects(client.pull(), safeError('NETWORK_ERROR'))

  responseStatus = 200
  for (const body of [responseBody, 'null', '[]', Buffer.from([0xff])]) {
    responseBody = body
    await assert.rejects(client.pull(), safeError('INVALID_BUNDLE'))
  }
  assert.equal(previewCount, 0)
  responseBody = JSON.stringify(remoteBundle)
  await assert.rejects(client.pull(), safeError('PREVIEW_FAILED'))
  assert.equal(previewCount, 1)
})

test('caps both declared and streamed downloads and accepts a JSON body at the limit', async t => {
  const limit = 16 * 1024 * 1024
  let mode = 'declared'
  let previewCount = 0
  const url = await listen(t, (req, res) => {
    if (mode === 'declared') {
      res.writeHead(200, { 'content-length': limit + 1 }).flushHeaders()
      return
    }
    const body = Buffer.alloc(mode === 'streamed' ? limit + 1 : limit, 0x20)
    body.write('{}')
    const headers = mode === 'streamed' ? { 'transfer-encoding': 'chunked' } : { 'content-length': body.length }
    res.writeHead(200, headers).end(body)
  })
  const client = createClient({ previewBundle() { return ++previewCount } })
  client.configure({ url })
  await assert.rejects(client.pull(), safeError('DOWNLOAD_LIMIT'))
  mode = 'streamed'
  await assert.rejects(client.pull(), safeError('DOWNLOAD_LIMIT'))
  assert.equal(previewCount, 0)
  mode = 'exact'
  assert.deepEqual(await client.pull(), { bundle: {}, preview: 1 })
})

test('the timeout covers both stalled headers and a stalled download', { timeout: 12_000 }, async t => {
  const url = await listen(t, (req, res) => {
    if (req.method === 'GET') res.writeHead(200).write('{')
  })
  const client = createClient()
  client.configure({ url })
  await Promise.all([
    assert.rejects(client.test(), safeError('TIMEOUT')),
    assert.rejects(client.pull(), safeError('TIMEOUT')),
  ])
})
