import { hostname } from 'node:os'
import { randomUUID } from 'node:crypto'
import { transaction } from './db.js'
import { check, hash } from './util.js'
import { redact } from './redact.js'
import { summarize, codexLoginStatus } from './stage-model.mjs'

const stateKey = 'model-summary'
const maxMessages = 24
const charLimit = 8000
const fresh = { provider: 'off', dailyLimit: 8, used: 0, day: '', revision: 0, lastResult: '', lastAt: null }
const dayKey = d => [d.getFullYear(),d.getMonth()+1,d.getDate()].join('-')

export function createSummaries({ db, service, collection, gateway, onChange, clock = Date.now,
  generate = summarize, loginStatus = codexLoginStatus, interval = 5000 }) {
  // Jobs hold references only. The text is resolved immediately before each call.
  db.exec(`CREATE TABLE IF NOT EXISTS stage_jobs(
    id TEXT PRIMARY KEY, session_id TEXT NOT NULL, message_ids TEXT NOT NULL,
    attempts INTEGER DEFAULT 0, next_at INTEGER DEFAULT 0, lease TEXT, leased_until INTEGER DEFAULT 0)`)
  const owner = hash(JSON.stringify([hostname(),db.location()]))
  const read = db.prepare('SELECT value_json FROM sync_settings WHERE key=?')
  const write = db.prepare('INSERT OR REPLACE INTO sync_settings(key,value_json,updated_at) VALUES(?,?,?)')
  const remove = db.prepare('DELETE FROM stage_jobs WHERE id=? AND lease=?')
  let timer, inFlight, controller

  function state() {
    const saved = JSON.parse(read.get(stateKey)?.value_json || 'null')
    const options = saved?.owner === owner ? saved : { ...fresh, owner }
    const today = dayKey(new Date(clock()))
    if (options.day !== today) Object.assign(options,{ day:today, used:0 })
    return options
  }

  function save(options) {
    write.run(stateKey,JSON.stringify(options),new Date(clock()).toISOString())
  }

  function status() {
    const { provider, dailyLimit, used, revision, lastResult, lastAt } = state()
    const pending = db.prepare('SELECT count(*) AS n FROM stage_jobs').get().n
    return { provider, dailyLimit, used, revision, lastResult, lastAt, pending, running:Boolean(controller) }
  }

  async function configure({ provider, dailyLimit, confirm }) {
    check(['codex','gateway','off'].includes(provider), '请选择整理方式')
    if (provider !== 'off') {
      check(confirm === true, '启用前请确认模型与发送范围')
      check(Number.isInteger(dailyLimit) && dailyLimit >= 1 && dailyLimit <= 100, '每日调用次数限 1 到 100 次')
      if (provider === 'codex') check(await loginStatus() === 'chatgpt', '请先用 ChatGPT 登录 Codex')
      if (provider === 'gateway') check(gateway().gateway && gateway().model, '请先保存网关和模型')
    }
    controller?.abort()
    transaction(db, () => {
      const options = state()
      const destination = provider === 'gateway' ? hash([gateway().gateway,gateway().model].join('\n')) : null
      if (provider !== options.provider || provider === 'off' || options.destination !== destination) {
        db.exec('DELETE FROM stage_jobs')
      }
      if (provider !== 'off') options.dailyLimit = dailyLimit
      options.provider = provider
      options.destination = destination
      options.needsKey = provider === 'gateway' && !!gateway().key
      options.lastResult = ''
      save(options)
    })
    return status()
  }

  function enqueue({sessionId,messageIds}) {
    if (state().provider === 'off') return
    const insert = db.prepare('INSERT OR IGNORE INTO stage_jobs(id,session_id,message_ids) VALUES(?,?,?)')
    for (let i=0; i<messageIds.length; i+=maxMessages) {
      const ids = messageIds.slice(i,i+maxMessages)
      insert.run(hash(JSON.stringify([sessionId,ids])),sessionId,JSON.stringify(ids))
    }
  }

  function selectionChanged() {
    controller?.abort()
    const {sources} = collection()
    db.prepare(`DELETE FROM stage_jobs WHERE session_id NOT IN
      (SELECT id FROM sessions WHERE source IN (SELECT value FROM json_each(?)))`).run(JSON.stringify(sources))
  }

  function claim() {
    const options = state()
    const config = collection()
    if (options.provider === 'off' || !config.enabled || options.used >= options.dailyLimit) return
    const now = clock()
    const job = db.prepare(`SELECT j.*,s.source,s.project_id FROM stage_jobs j JOIN sessions s ON j.session_id=s.id
      WHERE j.next_at<=? AND j.leased_until<=? ORDER BY j.rowid LIMIT 1`).get(now,now)
    if (!job) return
    const settings = gateway()
    if (options.provider === 'gateway' && (options.destination !== hash([settings.gateway,settings.model].join('\n')) ||
        (options.needsKey && !settings.key))) {
      const reason = '网关或登录状态有变化，请重新确认模型设置'
      if (options.lastResult !== reason) save({...options,lastResult:reason})
      return
    }
    const rows = db.prepare(`SELECT id,role,substr(content,1,?) AS content FROM messages
      WHERE session_id=? AND id IN (SELECT value FROM json_each(?)) AND role IN ('user','assistant') ORDER BY seq`)
      .all(charLimit,job.session_id,job.message_ids)
    if (!config.sources.includes(job.source) || !rows.length) {
      db.prepare('DELETE FROM stage_jobs WHERE id=?').run(job.id)
      return
    }
    const limit = Math.floor(charLimit / rows.length)
    const messages = rows.map(({role, content}) => ({role,content:redact(content).slice(0,limit)}))
    const lease = randomUUID()
    db.prepare('UPDATE stage_jobs SET lease=?, leased_until=? WHERE id=?').run(lease,now+180000,job.id)
    save({...options,used:options.used+1,lastAt:new Date(now).toISOString()})
    return {job, lease, rows, messages, provider:options.provider, settings}
  }

  function commit(work, result) {
    const {job,lease,rows} = work
    const options = state()
    if (!remove.run(job.id,lease).changes || options.provider !== work.provider) return false
    const session = db.prepare('SELECT project_id,source FROM sessions WHERE id=?').get(job.session_id)
    const config = collection()
    if (!config.enabled || !config.sources.includes(session?.source)) return false
    if (!result) {
      save({...options,lastResult:'本阶段没有需要长期保存的内容'})
      return false
    }
    const evidence = rows[result.evidence]
    const current = db.prepare('SELECT substr(content,1,?) AS content FROM messages WHERE session_id=? AND id=?')
      .get(charLimit,job.session_id,evidence?.id || '')
    if (!evidence || evidence.content !== current?.content || session.project_id !== job.project_id) {
      save({...options,lastResult:'原文或项目已变化，已跳过本次摘要'})
      return false
    }
    const topic = 'stage.' + job.id
    if (db.prepare('SELECT 1 FROM memories WHERE topic_key=? OR (source_message_id=? AND content=?)').get(topic,evidence.id,result.content)) return false
    service.create({
      project_id:session.project_id, category:result.category, title:redact(result.title), content:redact(result.content),
      source_session_id:job.session_id, source_message_id:evidence.id, status:'candidate', topic_key:topic,
      origin_flag:'llm', agent_tag:job.source, reason:'阶段摘要，待审核', author_agent:'memory-hub'
    })
    save({...options,revision:options.revision+1,lastResult:'已生成 1 条待审摘要'})
    return true
  }

  async function processJob() {
    if (!db.prepare('SELECT 1 FROM stage_jobs LIMIT 1').get()) return
    const work = transaction(db,claim)
    if (!work) return
    const {job,lease,messages,provider,settings} = work
    controller = new AbortController()
    const signal = controller.signal
    try {
      const result = await generate({provider,messages,...(provider === 'gateway' ? settings : {}),signal})
      if (!signal.aborted && transaction(db,()=>commit(work,result))) onChange?.()
    } catch (error) {
      if (signal.aborted) return
      transaction(db,()=>{
        const failed = job.attempts + 1
        const reason = error?.publicMessage || '模型处理失败，请检查登录、额度或网关设置'
        const retry = failed < 3
        if (retry) {
          db.prepare('UPDATE stage_jobs SET attempts=?,next_at=?,lease=NULL,leased_until=0 WHERE id=? AND lease=?')
            .run(failed,clock()+60000*failed,job.id,lease)
        } else remove.run(job.id,lease)
        save({...state(),lastResult:reason + (retry ? '，稍后重试' : '，本阶段已保留本地整理结果')})
      })
    } finally {
      if (signal.aborted) db.prepare('UPDATE stage_jobs SET lease=NULL,leased_until=0 WHERE id=? AND lease=?').run(job.id,lease)
      controller = null
    }
  }

  function tick() {
    if (!inFlight) inFlight = processJob().finally(()=>{inFlight=null})
    return inFlight
  }
  function start() {
    if (timer) return
    timer = setInterval(()=>tick().catch(()=>console.error('无法读取本地摘要队列')), interval)
    timer.unref()
  }
  async function stop() {
    clearInterval(timer)
    timer = null
    controller?.abort()
    await inFlight
  }
  return {start,stop,tick,status,configure,enqueue,selectionChanged}
}
