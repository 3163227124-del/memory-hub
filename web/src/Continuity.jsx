import React, { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react'
import { CircleAlert, Clock, Copy, Laptop, Monitor, Radio, RefreshCw, X } from 'lucide-react'
import {
  AutoRememberField, defaultAutoRemember, defaultSelection, ImportDialog,
  isFirstAutoConfig, SourceChoices, supportsAutoRemember,
} from './Sources.jsx'
import { api, copy, num, sourceLabels, time, useHub } from './shared.jsx'
import './continuity.css'

const SyncContext = createContext(null)
export function useCollection() {
  return useContext(SyncContext).collection
}
export function useAgents() {
  return useContext(SyncContext).agents
}
const count = value => value == null ? '—' : num(value)
const message = error => error?.message || (error ? String(error) : '')
const isCollection = data => typeof data?.enabled === 'boolean' && Array.isArray(data.sources)
  && data.sources.every(id => Object.hasOwn(sourceLabels, id))
  && (data.autoRemember === undefined || typeof data.autoRemember === 'boolean')
  && (data.rememberedDecisions === undefined || (typeof data.rememberedDecisions === 'number' && Number.isFinite(data.rememberedDecisions)))
const isDevice = device => device?.id != null && typeof device.name === 'string'
const isNetwork = data => typeof data?.enabled === 'boolean' && typeof data.deviceName === 'string'
  && Array.isArray(data.peers) && data.peers.every(peer => isDevice(peer) && typeof peer.online === 'boolean')
  && Array.isArray(data.pending) && data.pending.every(isDevice)
const isAgents = data => Array.isArray(data) && data.every(item => typeof item?.client === 'string'
  && (item.lastReadAt === undefined || item.lastReadAt === null || typeof item.lastReadAt === 'string')
  && (item.lastReadCount === undefined || item.lastReadCount === null || (typeof item.lastReadCount === 'number' && Number.isFinite(item.lastReadCount) && item.lastReadCount >= 0))
  && (item.outdated === undefined || typeof item.outdated === 'boolean'))

export const agentNames = {
  codex: 'Codex',
  gemini: 'Gemini CLI',
  claude: 'Claude Code',
  alma: 'Alma',
}

function formatReadMeta(item) {
  if (!item.lastReadAt) return ''
  const when = time(item.lastReadAt)
  if (!when || when === '未知时间' || when === '暂无记录') return ''
  if (item.lastReadCount === 0) return `${when} · 已连接，当前无可用记忆`
  if (typeof item.lastReadCount === 'number') return `${when} · ${num(item.lastReadCount)} 条`
  return when
}

export function agentState(item) {
  if (!item || item.error) {
    return { key: 'error', label: '配置异常', short: '异常', tone: 'rose', readMeta: '', detail: item?.error || '无法读取客户端配置' }
  }
  const readMeta = formatReadMeta(item)
  if (item.installed && item.outdated === true) {
    return {
      key: 'outdated',
      label: '旧配置需更新',
      short: '需更新',
      tone: 'amber',
      readMeta,
      detail: readMeta
        ? `检测到旧版接入配置，请更新。最近启动读取 ${readMeta}。`
        : '检测到旧版接入配置，请更新以启用最新启动读取。',
    }
  }
  if (item.installed && readMeta) {
    return {
      key: 'read',
      label: '已读取',
      short: '已读取',
      tone: 'green',
      readMeta,
      detail: `最近启动读取 ${readMeta}。`,
    }
  }
  if (item.installed) {
    return {
      key: 'waiting',
      label: '等待首次读取',
      short: '等待首次读取',
      tone: 'amber',
      readMeta: '',
      detail: '已写入配置，等待客户端在新对话启动时读取。',
    }
  }
  if (item.foreign) {
    return { key: 'foreign', label: '其他安装', short: '其他安装', tone: 'slate', readMeta: '', detail: '请先在原安装位置移除接入配置。' }
  }
  return { key: 'unconfigured', label: '未接入', short: '未接入', tone: 'slate', readMeta: '', detail: '' }
}

export function summarizeAgents({ data, unavailable }) {
  if (unavailable) return { tone: 'rose', label: '客户端状态暂不可用', configured: 0, read: 0, waiting: 0, outdated: 0, errors: 0, foreign: 0, items: [] }
  if (!Array.isArray(data)) return { tone: 'slate', label: '', configured: 0, read: 0, waiting: 0, outdated: 0, errors: 0, foreign: 0, items: [] }
  const items = data.map(item => ({ ...item, name: agentNames[item.client] || item.client, state: agentState(item) }))
  const read = items.filter(i => i.state.key === 'read')
  const waiting = items.filter(i => i.state.key === 'waiting')
  const outdated = items.filter(i => i.state.key === 'outdated')
  const errors = items.filter(i => i.state.key === 'error')
  const foreign = items.filter(i => i.state.key === 'foreign')
  const configured = read.length + waiting.length + outdated.length
  let label = '尚未接入 Agent'
  let tone = 'slate'
  if (outdated.length > 0) {
    const parts = [`${outdated.length} 个旧配置需更新`]
    if (read.length > 0) parts.push(`${read.length} 个已读取`)
    if (waiting.length > 0) parts.push(`${waiting.length} 个等待首次读取`)
    label = parts.join(' · ')
    tone = 'amber'
  } else if (read.length > 0 && waiting.length === 0) {
    label = read.length === 1
      ? `${read[0].name} 已读取 · ${read[0].state.readMeta}`
      : `${read.length} 个客户端已读取`
    tone = 'green'
  } else if (read.length > 0 && waiting.length > 0) {
    label = `${read.length} 个已读取 · ${waiting.length} 个等待首次读取`
    tone = 'amber'
  } else if (waiting.length > 0) {
    label = waiting.length === 1
      ? `${waiting[0].name} 等待首次读取`
      : `${waiting.length} 个客户端等待首次读取`
    tone = 'amber'
  } else if (foreign.length > 0) {
    label = '检测到其他安装，待检查'
    tone = 'slate'
  } else if (errors.length > 0) {
    const sameDbError = errors.length === items.length && errors.every(i => i.state.detail.includes('本机文件数据库'))
    label = sameDbError ? '自动读取需本机文件数据库' : `客户端配置异常 · ${errors.length} 个`
    tone = 'rose'
  }
  if (configured > 0 && errors.length > 0) label += ` · ${errors.length} 个异常`
  return { tone, label, configured, read: read.length, waiting: waiting.length, outdated: outdated.length, errors: errors.length, foreign: foreign.length, items }
}
// Keep single-use invitations out of the shared status, including after POST.
function statusOnly(value) {
  if (Array.isArray(value)) return value
  const { invitation, expiresAt, ...status } = value
  return status
}

function useEndpoint(path, valid, pollMs = 4000) {
  const [data, setData] = useState(null)
  const [unavailable, setUnavailable] = useState('')
  const [failure, setFailure] = useState('')
  const [busy, setBusy] = useState('')
  const reading = useRef(null)
  const writing = useRef(false)

  const read = useCallback(async () => {
    if (reading.current || writing.current) return
    const controller = new AbortController()
    reading.current = controller
    const timeout = setTimeout(() => controller.abort(), 12000)
    try {
      const result = await api(path, 'GET', undefined, controller.signal)
      if (reading.current !== controller) return
      if (!valid(result)) throw new Error('服务返回的状态不完整')
      setData(statusOnly(result))
      setUnavailable('')
    } catch (error) {
      if (reading.current === controller) setUnavailable(controller.signal.aborted ? '读取超时' : message(error))
    } finally {
      clearTimeout(timeout)
      if (reading.current === controller) reading.current = null
    }
  }, [path, valid])

  useEffect(() => {
    const poll = () => { if (!document.hidden) read() }
    read()
    const timer = pollMs > 0 ? setInterval(poll, pollMs) : null
    document.addEventListener('visibilitychange', poll)
    return () => {
      if (timer) clearInterval(timer)
      document.removeEventListener('visibilitychange', poll)
      reading.current?.abort()
      reading.current = null
    }
  }, [read, pollMs])

  async function post(body) {
    if (writing.current || unavailable || !data) return
    writing.current = true
    reading.current?.abort()
    reading.current = null
    setBusy(body.action || 'settings')
    setFailure('')
    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), 120000)
    try {
      const result = await api(path, 'POST', body, controller.signal)
      if (!valid(result)) throw new Error('未收到完整状态，请重新读取')
      setData(statusOnly(result))
      return result
    } catch (error) {
      setFailure(controller.signal.aborted ? '操作超时，结果尚未确认，请核对最新状态。' : message(error))
    } finally {
      clearTimeout(timeout)
      writing.current = false
      setBusy('')
    }
  }

  return { data, unavailable, busy, failure, read, post, clearFailure: () => setFailure('') }
}

// Each endpoint establishes its own baseline. A missing endpoint must not hold up the other.
function useRevision(value, onRevision) {
  const previous = useRef()
  useEffect(() => {
    if (value == null) return
    if (previous.current != null && previous.current !== value) onRevision()
    previous.current = value
  }, [value, onRevision])
}

export function SyncProvider({ onRevision, children }) {
  const collection = useEndpoint('/continuity', isCollection)
  const network = useEndpoint('/peers', isNetwork)
  const agents = useEndpoint('/agents', isAgents, 12000)
  useRevision(collection.data?.revision, onRevision)
  useRevision(collection.data?.summaries?.revision, onRevision)
  useRevision(collection.data ? collection.data.lastMcpCall || 0 : null, onRevision)
  // Older peers only advertise lastSyncAt. With revision, idle heartbeats need no list reload.
  const peerRevision = network.data?.revision ?? network.data?.peers.map(p => [p.id, p.lastSyncAt])
  useRevision(JSON.stringify(peerRevision), onRevision)
  return <SyncContext.Provider value={{ collection, network, agents }}>{children}</SyncContext.Provider>
}

function collectionStatus({ data, unavailable, failure }) {
  if (unavailable) return '导入不可用'
  if (!data) return '读取中'
  if (failure || data.lastError) return '导入异常'
  if (data.running) return '正在导入'
  return data.enabled ? '自动导入已开启' : data.sources.length ? '自动导入已暂停' : '自动导入未开启'
}

function nextOrganization(data) {
  if (!data?.enabled || !data.pendingSessions || !data.nextOrganizeAt) return ''
  const date = new Date(data.nextOrganizeAt)
  if (!Number.isFinite(date.valueOf())) return ''
  if (date.valueOf() <= Date.now()) return '即将整理'
  const tomorrow = date.toDateString() === new Date().toDateString() ? '' : '明天 '
  return '预计 ' + tomorrow + date.toLocaleTimeString('zh-CN',{hour:'2-digit',minute:'2-digit'}) + ' 整理'
}

function importedSessions(sources, selected) {
  const recorded = sources.filter(row => selected.includes(row.source) && row.session_count > 0)
  if (!recorded.length) return '等待本机出现会话'
  const sessions = recorded.reduce((sum, row) => sum + row.session_count, 0)
  return `已从 ${recorded.length} 个来源收录 ${num(sessions)} 个会话`
}

export function AutoImportButton() {
  const { go, open, syncing, sources } = useHub()
  const collection = useCollection()
  const { data, busy, unavailable, failure } = collection
  const problem = unavailable || failure || data?.lastError
  const configure = !!data && !problem && !data.enabled
  const active = !problem && data?.enabled
  const label = configure ? (data.sources.length ? '恢复自动导入' : '开启自动导入') : collectionStatus(collection)
  const detail = active && !busy && !syncing && (nextOrganization(data) || importedSessions(sources, data.sources))
  return <button className="btn auto-import" data-active={active} data-error={!!problem} aria-label={busy || syncing ? '导入中…' : label}
    title={problem || (active ? `已选 ${data.sources.length} 个来源 · 空闲 ${data.idleMinutes} 分钟后整理` : '选择自动导入的来源')}
    disabled={!!busy || syncing} onClick={() => configure ? open('import',{automatic:true}) : go('settings',{section:'devices'})}>
    {problem ? <CircleAlert/> : <Radio/>}
    {busy || syncing ? '导入中…' : label}
    {detail && <small>{detail}</small>}
  </button>
}

export function ImportPanel({ automatic = false }) {
  const collection = useCollection()
  const agents = useAgents()
  const { go, close } = useHub()
  const [enabledStep, setEnabledStep] = useState(null)
  if (automatic && enabledStep) {
    const summary = summarizeAgents(agents)
    return <div className="source-picker onboarding-next">
      <div className="between">
        <h2>自动导入已开启</h2>
        <button className="icon-btn" onClick={close} aria-label="关闭"><X/></button>
      </div>
      <p className="muted">
        已启用 {enabledStep.sources.length} 个来源{enabledStep.hasAutoRemember
          ? (enabledStep.autoRemember ? '，明确的项目决定会随增量导入写入项目记忆，其余候选仍待审核。' : '，新增消息仅生成待审核候选。')
          : '，之后有新对话会自动更新。'}
      </p>
      <div className="next-agent-box">
        <strong>下一步 · 接入常用 Agent</strong>
        <p className="small muted">{summary.configured > 0
          ? `当前${summary.label}。可到接入页核对配置或预览新对话读取内容。`
          : '接入一次，以后在同一项目目录开新对话就能自动读取项目记忆。'}</p>
        {summary.errors > 0 && summary.configured === 0 && <p className="small sync-error">{summary.label}</p>}
      </div>
      <div className="between source-submit">
        <button className="btn ghost" onClick={close}>先回工作台</button>
        <button className="btn primary" onClick={() => { close(); go('settings', { section: 'agents' }) }}>
          {summary.configured > 0 ? '查看 Agent 状态' : '去接入 Agent'}
        </button>
      </div>
    </div>
  }
  if (automatic && (!collection.data || collection.data.enabled)) {
    return <div className="source-picker">
      <p>{collectionStatus(collection)}</p>
      <button className="btn" onClick={()=>go('settings',{section:'devices'})}>管理自动导入</button>
    </div>
  }
  return <ImportDialog automatic={automatic} collection={collection} onEnabled={step => {
    setEnabledStep(step)
    agents.read()
  }}/>
}

function networkStatus({ data, unavailable, failure }) {
  if (unavailable) return '设备不可用'
  if (!data) return '设备读取中'
  if (failure || data.lastError || data.peers.some(peer => peer.lastError)) return '设备异常'
  if (data.pending.length) return `${data.pending.length} 台待批准`
  if (data.request) return '等待批准'
  if (!data.enabled) return data.peers.length ? '同步已暂停' : '未配对'
  if (!data.peers.length) return '等待配对'
  return `${data.peers.filter(peer => peer.online).length}/${data.peers.length} 台在线`
}

export function SyncStatus({ onClick }) {
  const { collection, network } = useContext(SyncContext)
  const networkLabel = networkStatus(network)
  const summary = networkLabel === '未配对' ? collectionStatus(collection) : `${collectionStatus(collection)} · ${networkLabel}`
  const error = collection.unavailable || collection.failure || collection.data?.lastError || network.unavailable ||
    network.failure || network.data?.lastError || network.data?.peers.some(peer => peer.lastError)
  const pending = !error && Boolean(network.data?.pending.length)
  const Icon = error ? CircleAlert : RefreshCw
  const next = nextOrganization(collection.data)
  return <button type="button" className="sync-entry" aria-label="同步状态" aria-describedby="sync-summary"
    title={`同步状态 · ${summary}`} data-error={Boolean(error)} data-pending={pending} onClick={onClick}>
    <Icon size={16} aria-hidden="true" />
    <span><strong>同步状态</strong><small id="sync-summary">{summary}</small>{!error && next && <small>{next}</small>}</span>
  </button>
}

function ReadNotice({ endpoint, label }) {
  if (endpoint.unavailable) return <div className="row sync-error" role="status">
    <span>{label}不可用 · {endpoint.unavailable}</span>
    <button type="button" className="btn sm" onClick={endpoint.read}>重试</button>
  </div>
  if (!endpoint.data) return <span className="small muted" role="status">正在读取{label}…</span>
  return null
}

function Failure({ endpoint }) {
  const detail = endpoint.failure || message(endpoint.data?.lastError)
  if (!detail || endpoint.unavailable) return null
  if (endpoint.data?.peers?.some(peer => message(peer.lastError) === detail)) return null
  return <div className="row sync-error" role="alert">
    <span>{detail}</span>
    {endpoint.failure && <button className="btn ghost sm" type="button" onClick={endpoint.clearFailure}>关闭提示</button>}
  </div>
}

function Collection() {
  const collection = useCollection()
  const agents = useAgents()
  const { data, busy, unavailable, post } = collection
  const { syncing, sources, go, open, toast, stats } = useHub()
  const [draft, setDraft] = useState(null)
  const hasAutoRemember = supportsAutoRemember(data)
  const saved = {
    sources: data?.sources || [],
    idleMinutes: data?.idleMinutes ?? 15,
    ...(hasAutoRemember ? { autoRemember: data.autoRemember } : {}),
  }
  const form = draft ?? {
    sources: defaultSelection(data),
    idleMinutes: saved.idleMinutes,
    ...(hasAutoRemember ? { autoRemember: defaultAutoRemember(data) } : {}),
  }
  const minutes = Number(form.idleMinutes)
  const invalidMinutes = !Number.isSafeInteger(minutes) || minutes < 1 || minutes > 1440
  const invalid = !form.sources.length || invalidMinutes
  const locked = Boolean(busy || unavailable || syncing)
  const canRun = data?.enabled && !locked && !data.running && !draft
  const next = nextOrganization(data)
  const agentSummary = summarizeAgents(agents)
  const remembered = typeof data?.rememberedDecisions === 'number' ? data.rememberedDecisions : null

  async function save(enabled) {
    const firstConfig = isFirstAutoConfig(data)
    const body = enabled
      ? { sources: form.sources, idleMinutes: minutes, ...(hasAutoRemember ? { autoRemember: form.autoRemember } : {}) }
      : saved
    const result = await post({ enabled, ...body })
    if (!result) return
    setDraft(null)
    if (!result.lastError) {
      toast(enabled ? (firstConfig ? '自动导入已开启，接下来可接入 Agent' : '已保存，后续会话将自动导入') : '自动导入已暂停')
    }
  }

  return <section className="mh-group sync-row" aria-label="自动导入" data-editing={Boolean(draft)}>
    <h2><Radio size={17}/>本机会话</h2>
    <div>
      <ReadNotice endpoint={collection} label="导入状态"/>
      {data && <>
        <div className="auto-summary" data-active={data.enabled && !data.lastError && !unavailable}>
          <div className="between">
            <div role="status">
              <strong>{collectionStatus(collection)}</strong>
              {data.enabled && <p>{importedSessions(sources, saved.sources)}</p>}
            </div>
            <div className="row">
              {draft && <button type="button" className="btn ghost" disabled={locked} onClick={() => setDraft(null)}>取消修改</button>}
              {data.enabled && !draft
                ? <button type="button" className="btn" disabled={locked} onClick={() => save(false)}>暂停自动导入</button>
                : <button type="button" className="btn primary" disabled={locked || invalid} onClick={() => save(true)}>
                  {busy === 'settings' ? '保存中…' : data.enabled ? '保存设置' : saved.sources.length ? '恢复自动导入' : '开启自动导入'}
                </button>}
            </div>
          </div>
          {!data.enabled && <p>{saved.sources.length ? '已保留上次的选择，恢复后会补上暂停期间的变化。' : '开启后先导入已有会话，自动跳过本机未找到的来源。之后有新对话就会更新。'}</p>}
          {(data.enabled || stats.candidates > 0 || (remembered != null && remembered > 0)) && <div className="row">
            {remembered != null && (data.enabled || remembered > 0) && <span>已自动记住 {count(remembered)} 条决定</span>}
            {data.enabled && data.pendingSessions > 0 && <span>{count(data.pendingSessions)} 个会话待整理</span>}
            {next && <strong>{next}</strong>}
            {stats.candidates > 0 && <a className="settings-link" href="#memories?status=candidate">查看待审</a>}
            {data.enabled && <button className="settings-link" onClick={()=>go('settings',{section:'agents'})}>
              {agentSummary.configured > 0 ? agentSummary.label : '接入 Agent'}
            </button>}
          </div>}
          {draft && <span className="small muted">{!form.sources.length ? '请至少选择一个来源' : '更改尚未保存'}</span>}
          {data.summaries?.provider && data.summaries.provider !== 'off' && <p className="sync-error">已开启模型摘要，所选来源的新增片段会发送给已配置的模型。</p>}
        </div>
        <Failure endpoint={collection}/>
        <SourceChoices chosen={form.sources} disabled={locked} change={sources => setDraft({...form, sources})}/>
        {hasAutoRemember && <AutoRememberField checked={form.autoRemember} disabled={locked}
          onChange={autoRemember => setDraft({...form, autoRemember})}/>}
        <div className="sync-idle">
          <label className="sync-minutes"><Clock size={15}/>每段会话空闲
            <input type="number" min="1" max="1440" step="1" required aria-label="空闲分钟数" aria-invalid={invalidMinutes}
              value={form.idleMinutes} disabled={locked} onChange={event => setDraft({...form, idleMinutes:event.target.value})}/>
            分钟后整理
          </label>
          {invalidMinutes && <p className="sync-error" role="alert">请输入 1 至 1440 之间的整数。</p>}
          <p className="small muted">{hasAutoRemember && form.autoRemember
            ? '明确的项目决定会在增量导入后直接写入项目记忆，其余新消息会整理成待审核记忆，模型摘要仍待审核。关闭网页后，请保持 Memory Hub 服务运行。'
            : '新消息会整理成待审核记忆。已生效的记忆可被已接入的 Agent 在新对话中读取。关闭网页后，请保持 Memory Hub 服务运行。'}</p>
        </div>
        <details className="manual-tasks">
          <summary>手动操作与记录</summary>
          <div className="row">
            <button type="button" className="btn sm" disabled={!canRun} onClick={() => post({action:'scan'})}>{busy === 'scan' ? '扫描中…' : '立即扫描'}</button>
            <button type="button" className="btn sm" disabled={!canRun || !data.pendingSessions} onClick={() => post({action:'organize'})}>{busy === 'organize' ? '整理中…' : '立即整理'}</button>
            <button type="button" className="btn sm" disabled={locked} onClick={()=>open('import')}>仅导入一次</button>
            <button type="button" className="btn ghost sm" onClick={()=>go('coverage')}>提炼历史会话</button>
          </div>
          <div className="row small muted">
            <span>每 {(data.pollMs ?? 5000)/1000} 秒核对一次</span>
            {data.lastCheckedAt && <span>上次检查 {new Date(data.lastCheckedAt).toLocaleTimeString('zh-CN')}</span>}
            <span>上次扫描 {time(data.lastScanAt)}</span><span>最近变化 {time(data.lastChangeAt)}</span>
            <span>上次整理 {time(data.lastOrganizedAt)}</span><span>累计新增候选 {count(data.addedCandidates)} 条</span>
            {remembered != null && <span>累计自动记住 {count(remembered)} 条决定</span>}
          </div>
        </details>
      </>}
    </div>
  </section>
}

function expiryTime(value) {
  return new Date(typeof value === 'number' && value < 1e11 ? value * 1000 : value).getTime()
}

function Pairing() {
  const { toast } = useHub()
  const { network } = useContext(SyncContext)
  const { data, busy, unavailable, post } = network
  const [invite, setInvite] = useState(null)
  const [input, setInput] = useState(null)
  const [revokeId, setRevokeId] = useState(null)
  const [note, setNote] = useState('')
  const joinButton = useRef(null)
  const locked = Boolean(busy || unavailable)
  const paired = Boolean(data?.peers.length)
  const pending = Boolean(data?.pending.length)
  const [sent, setWaiting] = useState(false)
  const waiting = data?.request || (sent && data?.request === undefined)

  useEffect(() => {
    if (paired || pending || !data?.enabled) setWaiting(false)
    if (paired || pending) {
      setInput(null)
      setNote('')
    }
  }, [paired, pending, data?.enabled])

  useEffect(() => {
    if (!invite) return
    if (!data?.enabled || paired || pending) {
      setInvite(null)
      return
    }
    const timer = setTimeout(() => {
      setInvite(null)
      setNote('邀请已过期，请重新生成。')
    }, Math.max(0, expiryTime(invite.expiresAt) - Date.now()))
    return () => clearTimeout(timer)
  }, [data?.enabled, paired, pending, invite])

  function closeInput() {
    setInput(null)
    network.clearFailure()
    joinButton.current?.focus()
  }

  async function act(action, options = {}) {
    if (locked) return
    setNote('')
    const result = await post({ action, ...options })
    if (!result) return
    if (action === 'invite') {
      if (typeof result.invitation !== 'string' || !result.invitation || !result.expiresAt || !Number.isFinite(expiryTime(result.expiresAt))) {
        setNote('未收到有效的一次性邀请。')
        return
      }
      setInvite({ value: result.invitation, expiresAt: result.expiresAt })
    }
    if (action === 'join' && !result.lastError) {
      closeInput()
      setWaiting(result.enabled && !result.peers.length && !result.pending.length)
    }
    if (action === 'disable' && !result.enabled) {
      setInvite(null)
      setInput(null)
    }
    if (action === 'revoke') setRevokeId(null)
  }

  const other = data?.peers[0] || data?.pending[0] || data?.request
  return <section className="mh-group sync-row device-pair" aria-label="配对设备">
    <h2><Monitor size={17} />跨电脑同步</h2>
    <div>
      <ReadNotice endpoint={network} label="设备状态" />
      {data && <>
        {!paired && !pending && !waiting && <p>同一台电脑上的 Agent 共用本机库。需要在另一台电脑上继续时，再配对两台设备。</p>}
        {!unavailable && <div className="device-line" role="status" data-online={other?.online && data.enabled}>
          <div><Monitor/><strong>{data.deviceName}</strong><small>本机</small></div>
          <span>{networkStatus(network)}</span>
          <div><Laptop/><strong>{other?.name || '另一台电脑'}</strong><small>{other?.lastSyncAt ? '最近同步 ' + time(other.lastSyncAt) : '同一局域网'}</small></div>
        </div>}
        <p className="small">{paired
          ? data.enabled
            ? `两台电脑在线时会自动双向同步。应用内的修改会尽快发送，每 ${(data.syncIntervalMs ?? 30000)/1000} 秒再核对一次，有差异才传输记忆。`
            : '已暂停自动同步。恢复后会自动核对两台电脑的变化。'
          : '在第一台电脑生成邀请，粘贴到另一台，再回到第一台批准。'}</p>
        <p className="small muted" id="sync-scope">同步项目路径、全部记忆（含待审和遗忘历史）、版本、冲突和来源摘录。会话全文和项目文件留在原设备。</p>
        <div className="row">
          {!paired && !pending && !waiting && <>
            <button type="button" className="btn primary" disabled={locked || input !== null || Boolean(invite)} aria-describedby="sync-scope"
              onClick={() => act('invite')}>{busy === 'invite' ? '生成中…' : '生成邀请'}</button>
            <button type="button" className="btn" disabled={locked || Boolean(invite)} aria-expanded={input !== null} ref={joinButton}
              onClick={() => {setNote(''); input === null ? setInput('') : closeInput()}}>输入邀请</button>
          </>}
          {paired && <button type="button" className="btn" disabled={locked} onClick={() => act('sync')}>
            {busy === 'sync' ? '同步中…' : data.enabled ? '立即同步' : '恢复同步'}
          </button>}
          {data.request && <button type="button" className="btn" disabled={locked} onClick={() => act('revoke',{id:data.request.id})}>取消申请</button>}
          {data.enabled && !data.request && <button type="button" className="btn ghost" disabled={locked} onClick={() => act('disable')}>暂停同步</button>}
        </div>
        {waiting && !unavailable && !paired && !pending && <p className="small muted" role="status">申请已提交，请保持连接并在旧设备上批准。</p>}
        {invite && !unavailable && <div className="sync-invite" role="group" aria-label="一次性邀请">
          <label className="field">一次性邀请 · {time(invite.expiresAt)} 到期
            <textarea readOnly rows={2} spellCheck={false} value={invite.value} onFocus={event => event.target.select()} />
          </label>
          <div className="row">
            <button type="button" className="btn sm" disabled={locked} onClick={() => copy(invite.value, toast)}><Copy />复制邀请</button>
            <button type="button" className="btn ghost sm" onClick={() => {setInvite(null); setNote('邀请已隐藏，过期前仍有效。暂停同步可取消邀请。')}}>隐藏邀请</button>
            <button type="button" className="btn ghost sm" disabled={locked} onClick={() => act('disable')}>取消邀请</button>
          </div>
        </div>}
        {input !== null && <form className="sync-invite" onSubmit={event => {
          event.preventDefault()
          if (input.trim()) act('join', { invitation: input.trim() })
        }} onKeyDown={event => { if (event.key === 'Escape' && !busy) closeInput() }}>
          <label className="field">一次性邀请
            <textarea autoFocus required rows={2} autoComplete="off" spellCheck={false} disabled={locked}
              placeholder="粘贴旧设备生成的邀请" value={input} onChange={event => setInput(event.target.value)} />
          </label>
          <div className="row">
            <button type="submit" className="btn primary" aria-describedby="sync-scope" disabled={locked || !input.trim()}>{busy === 'join' ? '申请中…' : '确认加入'}</button>
            <button type="button" className="btn ghost" disabled={Boolean(busy)} onClick={closeInput}>取消</button>
          </div>
        </form>}
        {note && <p className="small muted" role="status">{note}</p>}
        <Failure endpoint={network} />
        {!unavailable && data.pending.map(item => <div key={item.id} className="between sync-peer" role="group" aria-label={`待批准 ${item.name}`}>
          <span><strong>{item.name}</strong> · 请求配对，请核对设备名</span>
          <div className="row">
            <button type="button" className="btn primary sm" disabled={locked} aria-describedby="sync-scope" onClick={() => act('approve', {id:item.id})}>批准</button>
            <button type="button" className="btn sm" disabled={locked} onClick={() => act('reject', {id:item.id})}>拒绝</button>
          </div>
        </div>)}
        {!unavailable && data.peers.map(peer => <div key={peer.id} className="between sync-peer" role="group" aria-label={`配对设备 ${peer.name}`}>
          <div>
            <strong>{peer.name}</strong> · {peer.online ? '在线' : '离线'}
            <span className="muted"> · 上次同步 {time(peer.lastSyncAt)}</span>
            {peer.lastError && <p className="sync-error" role="status">{message(peer.lastError)}</p>}
          </div>
          {revokeId === peer.id ? <div className="row">
            <button type="button" className="btn danger sm" disabled={locked} onClick={() => act('revoke', {id:peer.id})}>确认撤销</button>
            <button type="button" className="btn ghost sm" disabled={locked} onClick={() => setRevokeId(null)}>取消</button>
          </div> : <button type="button" className="btn ghost sm" disabled={locked} onClick={() => setRevokeId(peer.id)}>撤销配对</button>}
        </div>)}
      </>}
    </div>
  </section>
}

export function Continuity() {
  return <div className="sync-settings" role="group" aria-label="同步状态">
    <Collection />
    <Pairing />
  </div>
}
