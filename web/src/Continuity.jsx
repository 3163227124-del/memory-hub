import React, { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react'
import { CircleAlert, Clock, Copy, Laptop, Monitor, Radio, RefreshCw } from 'lucide-react'
import { SourceIcon } from './Sources.jsx'
import { api, copy, num, editorSources, optionalSources, sourceLabels, sourceName, time, useHub } from './shared.jsx'
import './continuity.css'

const SyncContext = createContext(null)
export function useCollection() {
  return useContext(SyncContext).collection
}
const standardSources = Object.keys(sourceLabels).filter(id => !optionalSources.includes(id))
const count = value => value == null ? '—' : num(value)
const message = error => error?.message || (error ? String(error) : '')
const isCollection = data => typeof data?.enabled === 'boolean' && Array.isArray(data.sources)
  && data.sources.every(id => Object.hasOwn(sourceLabels, id))
const isDevice = device => device?.id != null && typeof device.name === 'string'
const isNetwork = data => typeof data?.enabled === 'boolean' && typeof data.deviceName === 'string'
  && Array.isArray(data.peers) && data.peers.every(peer => isDevice(peer) && typeof peer.online === 'boolean')
  && Array.isArray(data.pending) && data.pending.every(isDevice)

// Keep single-use invitations out of the shared status, including after POST.
function statusOnly({ invitation, expiresAt, ...status }) {
  return status
}

function useEndpoint(path, valid) {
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
    const timer = setInterval(poll, 4000)
    document.addEventListener('visibilitychange', poll)
    return () => {
      clearInterval(timer)
      document.removeEventListener('visibilitychange', poll)
      reading.current?.abort()
      reading.current = null
    }
  }, [read])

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
  useRevision(collection.data?.revision, onRevision)
  useRevision(collection.data?.summaries?.revision, onRevision)
  useRevision(collection.data ? collection.data.lastMcpCall || 0 : null, onRevision)
  // Older peers only advertise lastSyncAt. With revision, idle heartbeats need no list reload.
  const peerRevision = network.data?.revision ?? network.data?.peers.map(p => [p.id, p.lastSyncAt])
  useRevision(JSON.stringify(peerRevision), onRevision)
  return <SyncContext.Provider value={{ collection, network }}>{children}</SyncContext.Provider>
}

function collectionStatus({ data, unavailable, failure }) {
  if (unavailable) return '采集不可用'
  if (!data) return '采集读取中'
  if (failure || data.lastError) return '采集异常'
  if (data.running) return '采集中'
  return data.enabled ? '采集已开启' : data.sources.length ? '采集已暂停' : '采集未开启'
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
  const summary = `${collectionStatus(collection)} · ${networkStatus(network)}`
  const error = collection.unavailable || collection.failure || collection.data?.lastError || network.unavailable ||
    network.failure || network.data?.lastError || network.data?.peers.some(peer => peer.lastError)
  const pending = !error && Boolean(network.data?.pending.length)
  const Icon = error ? CircleAlert : RefreshCw
  return <button type="button" className="sync-entry" aria-label="同步状态" aria-describedby="sync-summary"
    title={`同步状态 · ${summary}`} data-error={Boolean(error)} data-pending={pending} onClick={onClick}>
    <Icon size={16} aria-hidden="true" />
    <span><strong>同步状态</strong><small id="sync-summary">{summary}</small></span>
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

function Sources({ title, ids, chosen, change, disabled }) {
  return <fieldset disabled={disabled} className="sync-sources">
    <legend>{title}</legend>
    <div className="row">{ids.map(id => <label key={id}>
      <input type="checkbox" value={id} checked={chosen.includes(id)}
        onChange={event => change(event.target.checked ? [...chosen, id] : chosen.filter(item => item !== id))} />
      <SourceIcon id={id}/>{sourceName(id)}
    </label>)}</div>
  </fieldset>
}

function Collection() {
  const { collection } = useContext(SyncContext)
  const { data, busy, unavailable, post } = collection
  const { syncing } = useHub()
  const [draft, setDraft] = useState(null)
  const saved = { sources: data?.sources || [], idleMinutes: data?.idleMinutes ?? 15 }
  const form = draft || saved
  const minutes = Number(form.idleMinutes)
  const invalidMinutes = !Number.isSafeInteger(minutes) || minutes < 1 || minutes > 1440
  const invalid = !form.sources.length || invalidMinutes
  const locked = Boolean(busy || unavailable)
  const canRun = data?.enabled && !locked && !data.running && !syncing && !draft && saved.sources.length > 0
  const choose = sources => setDraft({ ...form, sources })
  async function save(enabled) {
    const body = enabled ? { sources: form.sources, idleMinutes: minutes } : saved
    const result = await post({ enabled, ...body })
    if (enabled && result?.enabled) setDraft(null)
  }
  return <>
    <section className="mh-group sync-row" aria-label="自动采集" data-editing={Boolean(draft)}>
      <h2><Radio size={17} />自动采集</h2>
      <div>
        <ReadNotice endpoint={collection} label="采集状态" />
        {data && <>
          {!unavailable && <div className="row small muted" role="status">
            <strong>{data.enabled ? '已开启' : data.sources.length ? '已暂停' : '未开启'}</strong>
            {data.running && <span>运行中</span>}
            <span>上次扫描 {time(data.lastScanAt)}</span><span>最近变化 {time(data.lastChangeAt)}</span>
          </div>}
          <p className="small muted">勾选授权的来源，启用后在本机采集会话。关闭网页后，Memory Hub 服务仍需运行。</p>
          <Sources title="编辑器与 Copilot" ids={editorSources} chosen={form.sources} change={choose} disabled={locked} />
          <Sources title="其他客户端" ids={standardSources} chosen={form.sources} change={choose} disabled={locked} />
          <Sources title="可选来源 · 命令行" ids={optionalSources.filter(id => !editorSources.includes(id))} chosen={form.sources} change={choose} disabled={locked} />
          <div className="row">
            <button type="button" className="btn primary" disabled={locked || invalid || (data.enabled && !draft)} onClick={() => save(true)}>
              {busy === 'settings' ? '保存中…' : data.enabled ? '保存设置' : '启用自动采集'}
            </button>
            {data.enabled && <button type="button" className="btn" disabled={locked} onClick={() => save(false)}>暂停采集</button>}
            <button type="button" className="btn" disabled={!canRun} onClick={() => post({action:'scan'})}>{busy === 'scan' ? '扫描中…' : '立即扫描'}</button>
            {draft && <button type="button" className="btn ghost" disabled={locked} onClick={() => setDraft(null)}>取消修改</button>}
            {!form.sources.length && <span className="small muted">请至少选择一个来源</span>}
            {draft && form.sources.length > 0 && <span className="small muted">更改尚未保存</span>}
          </div>
          <Failure endpoint={collection} />
        </>}
      </div>
    </section>
    <section className="mh-group sync-row" aria-label="阶段整理">
      <h2><Clock size={17} />阶段整理</h2>
      <div>
        {data ? <>
          <div className="row">
            <label className="sync-minutes">空闲 <input type="number" min="1" max="1440" step="1" required aria-label="空闲分钟数" aria-invalid={invalidMinutes}
              value={form.idleMinutes} disabled={locked} onChange={event => setDraft({...form, idleMinutes:event.target.value})} /> 分钟后整理</label>
            <button type="button" className="btn" disabled={!canRun} onClick={() => post({action:'organize'})}>{busy === 'organize' ? '整理中…' : '立即整理'}</button>
            <a className="btn ghost" href="#memories?status=candidate">查看待审</a>
          </div>
          {invalidMinutes && <p className="sync-error" role="alert">请输入 1 至 1440 之间的整数。</p>}
          <p className="small muted">随自动采集启停，只生成待审核的候选记忆。修改时间后请保存采集设置。</p>
          {!unavailable && <div className="row small muted" role="status">
            <span>{count(data.pendingSessions)} 个会话待整理</span><span>上次整理 {time(data.lastOrganizedAt)}</span>
            <span>新增候选 {count(data.addedCandidates)} 条</span>
          </div>}
        </> : <p className="small muted">{unavailable ? '阶段整理不可用' : '正在读取整理状态…'}</p>}
      </div>
    </section>
  </>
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
    <h2><Monitor size={17} />配对设备</h2>
    <div>
      <ReadNotice endpoint={network} label="设备状态" />
      {data && <>
        {!unavailable && <div className="device-line" role="status" data-online={other?.online && data.enabled}>
          <div><Monitor/><strong>{data.deviceName}</strong><small>本机</small></div>
          <span>{networkStatus(network)}</span>
          <div><Laptop/><strong>{other?.name || '另一台电脑'}</strong><small>{other?.lastSyncAt ? '最近同步 ' + time(other.lastSyncAt) : '同一局域网'}</small></div>
        </div>}
        <p className="small">{paired ? '两台电脑都在运行时，记忆会自动双向同步。' : '在第一台电脑生成邀请，粘贴到另一台，再回到第一台批准。'}</p>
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
    <Pairing />
    <Collection />
  </div>
}
