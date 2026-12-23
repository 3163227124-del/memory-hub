import { constants, randomBytes } from 'node:crypto'
import { createServer, request } from 'node:https'
import { isIPv4 } from 'node:net'
import { networkInterfaces } from 'node:os'
import { check } from './util.js'

export const MAX_PACKET = 4 * 1024 * 1024
const CONTROL = 4096
const DEADLINE = 8000
const PREFIX = '/peer/v1/'
const routes = new Set(['join','state','pull','push','revoke','push_begin','push_chunk','push_commit','pull_chunk'])
const largeReq = route => route === 'push' || route === 'push_chunk'
const largeRes = route => route === 'pull' || route === 'pull_chunk'
const messages = {
  400: '配对或同步数据无效', 401: '设备凭据无效或已撤销', 403: '设备尚未获准同步',
  409: '设备状态已变化，请重试', 413: '超过同步大小上限，请核对两端版本和数据量',
  422: '记忆版本或项目映射无法合并', 500: '对方无法完成局域网操作',
}
// OpenSSL's TLS 1.3 external PSK callback uses SHA-256. There is no certificate
// trust, TLS downgrade, session ticket, or application data before the handshake.
const tls = {
  minVersion: 'TLSv1.3', maxVersion: 'TLSv1.3', ciphers: 'TLS_AES_128_GCM_SHA256',
  ecdhCurve: 'X25519:P-256', secureOptions: constants.SSL_OP_NO_TICKET,
}

export function secret() { return randomBytes(32).toString('base64url') }
export function isSecret(value) {
  return typeof value === 'string' && /^[\w-]{43}$/.test(value) && Buffer.from(value, 'base64url').toString('base64url') === value
}
export const uuid = value => typeof value === 'string' && /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/.test(value)
export const isPort = value => Number.isInteger(value) && value > 0 && value <= 65535 && value !== 4177
export function exact(value, keys) {
  check(value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key)), messages[400])
}
function privateAddress(address) {
  return isIPv4(address) && /^(?:10\.|192\.168\.|172\.(?:1[6-9]|2[0-9]|3[01])\.)/.test(address)
}
export const allowedAddress = (address, loopback) => loopback ? address === '127.0.0.1' : privateAddress(address)

export function localAddress({host, loopback, destination}) {
  if (host || loopback) {
    const address = host ?? '127.0.0.1'
    check(allowedAddress(address, loopback), '请选择本机的局域网 IPv4 地址')
    return address
  }
  const candidates = Object.values(networkInterfaces()).flat().filter(item => !item.internal && privateAddress(item.address))
  const ipv4 = address => address.split('.').reduce((value, octet) => (value << 8) | Number(octet), 0)
  const sameSubnet = item => (ipv4(item.address) & ipv4(item.netmask)) === (ipv4(destination) & ipv4(item.netmask))
  const address = (destination && candidates.find(sameSubnet) || candidates[0])?.address
  check(address, '未找到本机的局域网 IPv4 地址', 409)
  return address
}

export function fail(code) { check(false, messages[code], code) }

function encode(value, max) {
  const body = JSON.stringify(value)
  if (Buffer.byteLength(body) > max) fail(413)
  return body
}
async function read(stream, max) {
  const {headers} = stream
  if (headers['content-type'] !== 'application/json' || headers['content-encoding'] || headers['transfer-encoding']) fail(400)
  const size = Number(headers['content-length'])
  if (!Number.isSafeInteger(size) || size < 2) fail(400)
  if (size > max) fail(413)
  const chunks = []
  let length = 0
  for await (const chunk of stream) {
    length += chunk.length
    if (length > size) fail(400)
    chunks.push(chunk)
  }
  if (length !== size) fail(400)
  try { return JSON.parse(Buffer.concat(chunks, length).toString('utf8')) } catch { fail(400) }
}
function reply(res, code, value, max) {
  const body = encode(value, max)
  res.writeHead(code, {'Content-Type':'application/json', 'Content-Length':Buffer.byteLength(body),
    'Cache-Control':'no-store', Connection:'close'})
  res.end(body)
}

export function listener({credential, dispatch, loopback}) {
  const authenticated = new WeakMap()
  const sockets = new Set()
  const busy = new Set()
  const server = createServer({...tls, handshakeTimeout:DEADLINE, connectionsCheckingInterval:1000,
    headersTimeout:DEADLINE, requestTimeout:DEADLINE, maxHeaderSize:4096,
    pskCallback(socket, identity) {
      if (!allowedAddress(socket.remoteAddress, loopback)) return null
      const key = credential(identity)
      if (!key) return null
      authenticated.set(socket, {identity, key})
      return Buffer.from(key, 'base64url')
    },
  }, async (req, res) => {
    const auth = authenticated.get(req.socket)
    const route = req.url?.startsWith(PREFIX) ? req.url.slice(PREFIX.length) : ''
    const valid = auth && credential(auth.identity) === auth.key
    if (!valid || req.method !== 'POST' || !routes.has(route) || busy.has(auth.identity)) {
      reply(res, valid ? 409 : 401, {}, CONTROL)
      return
    }
    busy.add(auth.identity)
    try {
      const body = await read(req, largeReq(route) ? MAX_PACKET : CONTROL)
      if (credential(auth.identity) !== auth.key) fail(401)
      reply(res, 200, dispatch(route, body, auth.identity, req.socket.remoteAddress), largeRes(route) ? MAX_PACKET : CONTROL)
    } catch (error) {
      if (!res.headersSent && !res.destroyed) {
        const code = Object.hasOwn(messages, error.statusCode) ? error.statusCode : 500
        reply(res, code, {}, CONTROL)
      }
    } finally { busy.delete(auth.identity) }
  })
  server.maxConnections = 12
  server.maxRequestsPerSocket = 1
  server.on('connection', socket => {
    sockets.add(socket)
    const timer = setTimeout(() => socket.destroy(), DEADLINE)
    timer.unref()
    socket.once('close', () => { clearTimeout(timer); sockets.delete(socket) })
  })
  // HTTP defaults otherwise accept a request body before application authorization.
  server.on('checkContinue', (req, res) => reply(res, 400, {}, CONTROL))
  server.on('checkExpectation', (req, res) => reply(res, 400, {}, CONTROL))
  server.on('error', () => {})
  return {
    async listen(host, port) {
      await new Promise((resolve, reject) => {
        server.once('error', reject)
        server.listen({host, port, exclusive:true}, () => { server.off('error', reject); resolve() })
      })
      return server.address().port
    },
    close() {
      for (const socket of sockets) socket.destroy()
      return new Promise(resolve => server.close(() => resolve()))
    },
  }
}

export async function rpc({host, port, identity, key}, route, value, activation) {
  const body = encode(value, largeReq(route) ? MAX_PACKET : CONTROL)
  const signal = AbortSignal.any([activation.signal, AbortSignal.timeout(DEADLINE)])
  try {
    return await new Promise((resolve, reject) => {
      const req = request({...tls, hostname:host, port, path:PREFIX + route, method:'POST', family:4,
        localAddress:activation.host, signal, agent:false, ca:[], rejectUnauthorized:true,
        pskCallback:() => ({identity, psk:Buffer.from(key, 'base64url')}),
        headers:{'Content-Type':'application/json', 'Content-Length':Buffer.byteLength(body), Connection:'close'},
      }, async res => {
        try {
          if (res.statusCode !== 200) { res.destroy(); fail(res.statusCode in messages ? res.statusCode : 500) }
          resolve(await read(res, largeRes(route) ? MAX_PACKET : CONTROL))
        } catch (error) { reject(error) }
      })
      req.on('error', reject)
      req.on('socket', socket => socket.once('secureConnect', () => {
        // OpenSSL 3.5 reports TLS 1.3 external PSK handshakes as isSessionReused()===true
        // even with SSL_OP_NO_TICKET and fresh ECDHE. Verify protocol, cipher and ECDHE instead.
        if (!socket.authorized || socket.getProtocol() !== 'TLSv1.3' || !socket.getEphemeralKeyInfo()?.name) {
          req.destroy(new Error('TLS verification failed'))
          return
        }
        req.end(body)
      }))
    })
  } catch (error) {
    if (error.publicMessage) throw error
    check(false, '无法建立局域网安全连接，请检查对方已启用、邀请码及网络地址', 502)
  }
}
