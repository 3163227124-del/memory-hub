import { createServer } from 'node:http'
import { fileURLToPath } from 'node:url'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import express from 'express'
import { createApp } from './app.js'
import { startBackupScheduler } from './backup.mjs'
import { registerRefreshPort } from './agents/refresh.mjs'

const port = Number(process.env.PORT ?? 4177)
if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('端口无效')
const host = '127.0.0.1'
const app = createApp()
const server = createServer(app)
let vite
if (process.argv.includes('--dev')) {
  const { createServer:createVite } = await import('vite')
  vite = await createVite({server:{host,middlewareMode:true,hmr:{server},cors:false}})
  app.use(vite.middlewares)
} else {
  const dist = fileURLToPath(new URL('../dist',import.meta.url))
  app.use(express.static(dist,{index:'index.html'}))
  app.get('/{*path}',(_req,res)=>{
    if (existsSync(join(dist,'index.html'))) return res.sendFile(join(dist,'index.html'))
    res.status(503).type('text').send('Memory Hub API 已启动。请运行 npm run build 构建前端。')
  })
}
let stopBackups
let stopping = false
server.listen(port,host,()=>{
  if (stopping) return
  registerRefreshPort(app.locals.db,server.address().port)
  stopBackups = startBackupScheduler(app.locals.backups)
  for (const worker of [app.locals.continuity, app.locals.peers, app.locals.summaries]) {
    Promise.resolve().then(()=>worker.start()).catch(()=>console.error('后台同步暂不可用，请检查连接设置。'))
  }
  console.log('Memory Hub http://'+host+':'+server.address().port)
})
async function shutdown() {
  if (stopping) return
  stopping = true
  const httpClosed = new Promise(resolve=>server.close(resolve))
  const forceConnections = setTimeout(()=>server.closeAllConnections?.(),30_000)
  const forceExit = setTimeout(()=>{
    console.error('Memory Hub 关闭超时，未发布的备份将在重启时检查。')
    process.exit(1)
  },35_000)
  try {
    app.locals.cancelLogin()
    const results = await Promise.allSettled([stopBackups?.(),app.locals.backups.stop(),app.locals.summaries.stop(),
      app.locals.continuity.stop(),app.locals.peers.stop(),vite?.close(),httpClosed])
    app.locals.db.close()
    if (results.some(result=>result.status==='rejected')) process.exitCode=1
  } finally {
    clearTimeout(forceConnections)
    clearTimeout(forceExit)
  }
}
process.on('SIGTERM',shutdown)
process.on('SIGINT',shutdown)
if (process.env.MH_DESKTOP_PARENT === '1') process.stdin.once('end',shutdown).resume()
