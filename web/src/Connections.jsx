import React, { useEffect, useMemo, useRef, useState } from 'react'
import {
  ArrowRight, Check, Cloud, Copy, Database, Download, FolderKanban,
  MessageSquare, Plug, RefreshCw, Search, ShieldCheck, Sparkles, Upload, X,
} from 'lucide-react'
import {
  api, Badge, copy, download, Empty, ErrorBox, Heading, Highlight,
  hasRecords, Loading, num, sourceName, time, useHub, useLoad,
} from './shared.jsx'

import { McpSetup, ModelSettings } from './ModelSettings.jsx'
import { AgentAccess } from './AgentAccess.jsx'
import GatewayStatus from './GatewayStatus.jsx'
import { Continuity } from './Continuity.jsx'
import './modules.css'

const types = [
  ['all', '全部'],
  ['memory', '记忆'],
  ['message', '会话消息'],
  ['project', '项目'],
]

export function SearchDialog({ initialType = 'all', initialSource = '' }) {
  const { projects = [], sources = [], open, go, close, refresh, version } = useHub()
  const [query, setQuery] = useState('')
  const [type, setType] = useState(initialType)
  const [source, setSource] = useState(initialSource)
  const [projectId, setProjectId] = useState('')
  const [cursor, setCursor] = useState(0)
  const listRef = useRef()

  const trimmed = query.trim()
  const searchPath = trimmed
    ? `/search?${new URLSearchParams({
      q: trimmed,
      ...(type !== 'all' ? { type } : {}),
      ...(source ? { source } : {}),
      ...(projectId ? { project_id: projectId } : {}),
    }).toString()}`
    : null

  const state = useLoad(searchPath, version, 160)
  const results = state.data || []
  const projectNames = useMemo(() => new Map(projects.map(p => [p.id, p.name])), [projects])

  useEffect(() => { setCursor(0) }, [trimmed, type, source, projectId])
  useEffect(() => {
    if (!listRef.current || !results.length) return
    const el = listRef.current.querySelector(`[data-idx="${cursor}"]`)
    el?.scrollIntoView({ block: 'nearest' })
  }, [cursor, results.length])

  function pick(item) {
    if (!item) return
    if (item.type === 'memory') {
      open('memory', { id: item.id })
      refresh()
    } else if (item.type === 'message') {
      open('session', { id: item.session_id, messageId: item.id })
    } else {
      go('projects', { id: item.project_id || item.id })
    }
  }

  function onKeyDown(e) {
    if (e.key === 'ArrowDown' && results.length) {
      e.preventDefault()
      setCursor(c => (c + 1) % results.length)
    } else if (e.key === 'ArrowUp' && results.length) {
      e.preventDefault()
      setCursor(c => (c - 1 + results.length) % results.length)
    } else if (e.key === 'Enter' && results[cursor]) {
      e.preventDefault()
      pick(results[cursor])
    }
  }

  const quickLinks = projects.filter(p => p.id !== 'inbox').slice(0, 5)

  return (
    <div className="flex flex-col min-h-0 max-h-inherit" onKeyDown={onKeyDown}>
      <div className="palette-input-row">
        <Search size={18} className="shrink-0 text-[var(--muted)]" />
        <input
          data-focus
          type="search"
          aria-label="全局搜索记忆、会话、项目"
          placeholder={type === 'message' ? '输入聊天记录里的关键词' : '搜索记忆、历史会话和项目'}
          value={query}
          onChange={e => setQuery(e.target.value)}
        />
        <button type="button" className="icon-btn" aria-label="关闭搜索" onClick={close}><X size={17} /></button>
      </div>

      <div className="px-4 py-2.5 border-b border-[var(--line)] flex flex-wrap items-center gap-2 bg-[var(--soft)]">
        <div className="row gap-1">
          {types.map(([key, label]) => (
            <button key={key} type="button" aria-pressed={type === key} className={`btn sm ${type === key ? 'primary' : 'ghost'}`} onClick={() => setType(key)}>{label}</button>
          ))}
        </div>
        <select aria-label="来源过滤" className="text-[12px] py-1" value={source} onChange={e => setSource(e.target.value)}>
          <option value="">不限来源</option>
          {sources.filter(hasRecords).map(s => <option key={s.source} value={s.source}>{sourceName(s.source)}</option>)}
        </select>
        <select aria-label="项目过滤" className="text-[12px] py-1 max-w-[160px]" value={projectId} onChange={e => setProjectId(e.target.value)}>
          <option value="">不限项目</option>
          {projects.map(p => <option key={p.id} value={p.id}>{p.id === 'inbox' ? '未归类' : p.name}</option>)}
        </select>
      </div>

      <div ref={listRef} className="palette-list">
        {!trimmed && type === 'message' ? (
          <p className="p-3 small muted">选中搜索结果可定位到原文，点消息旁的「存为记忆」保留结论。</p>
        ) : !trimmed ? (
          <div className="stack p-2">
            <div className="small muted px-2">快速直达</div>
            <div className="grid gap-1 sm:grid-cols-2">
              {[
                ['overview', '工作台'],
                ['projects', '项目'],
                ['memories', '记忆库'],
                ['conflicts', '冲突中心'],
                ['handoff', '接续中心'],
                ['coverage', '数据来源'],
                ['backups', '备份与恢复'],
                ['settings', '连接设置'],
              ].map(([page, label]) => (
                <button key={page} type="button" className="palette-item" onClick={() => go(page)}>
                  <span className="row justify-between w-full text-[13px] font-medium">{label}<ArrowRight size={14} className="text-[var(--faint)]" /></span>
                </button>
              ))}
            </div>
            {!!quickLinks.length && (
              <>
                <div className="small muted px-2 mt-2">最近项目</div>
                {quickLinks.map(p => (
                  <button key={p.id} type="button" className="palette-item" onClick={() => go('projects', { id: p.id })}>
                    <div className="between w-full">
                      <strong className="text-[13px] truncate">{p.name}</strong>
                      <span className="small muted tabular">{num(p.session_count)} 会话</span>
                    </div>
                  </button>
                ))}
              </>
            )}
          </div>
        ) : state.error ? (
          <div className="p-3"><ErrorBox error={state.error} retry={state.retry} /></div>
        ) : state.loading ? (
          <div className="p-3"><Loading /></div>
        ) : !results.length ? (
          <Empty title="未找到匹配结果" text="尝试更换关键词，或放宽类型、来源、项目筛选条件。" />
        ) : (
          results.map((item, idx) => {
            const Icon = item.type === 'memory' ? Database : item.type === 'message' ? MessageSquare : FolderKanban
            const label = item.type === 'memory' ? '记忆' : item.type === 'message' ? '消息' : '项目'
            const tone = item.type === 'memory' ? 'green' : item.type === 'message' ? 'blue' : 'indigo'
            return (
              <button
                key={`${item.type}-${item.id}`}
                data-idx={idx}
                type="button"
                className={`palette-item ${idx === cursor ? 'active' : ''}`}
                onMouseEnter={() => setCursor(idx)}
                onClick={() => pick(item)}
              >
                <div className="flex w-full min-w-0 flex-nowrap items-center justify-between gap-2">
                  <span className="flex items-center gap-2 min-w-0 flex-1 flex-nowrap">
                    <Icon size={15} className="shrink-0 text-[var(--accent-ink)]" />
                    <strong className="text-[13.5px] truncate"><Highlight text={item.title || item.id} query={trimmed} /></strong>
                  </span>
                  <div className="row gap-1 shrink-0">
                    <Badge tone={tone}>{label}</Badge>
                    {item.source && <Badge tone="slate">{sourceName(item.source)}</Badge>}
                  </div>
                </div>
                {item.snippet && (
                  <span className="small muted line-clamp-2 [overflow-wrap:anywhere] pl-6">
                    <Highlight text={item.snippet} query={trimmed} />
                  </span>
                )}
                {item.project_id && (
                  <span className="small muted pl-6">{projectNames.get(item.project_id) || (item.project_id === 'inbox' ? '未归类' : item.project_id)}</span>
                )}
              </button>
            )
          })
        )}
      </div>

      <div className="px-4 py-2 border-t border-[var(--line)] between small muted bg-[var(--soft)]">
        <span>↑ ↓ 选择 · Enter 打开 · Esc 关闭</span>
        {trimmed && !state.loading && <span className="tabular">命中 {num(results.length)} 条</span>}
      </div>
    </div>
  )
}

function SettingGroup({ title, icon: Icon, children }) {
  const [expanded, setExpanded] = useState(true)
  const id = React.useId()
  return <section className="mh-group" aria-label={title}>
    <h2><button aria-expanded={expanded} aria-controls={id} onClick={() => setExpanded(!expanded)}>
      <Icon size={17} />{title}<span aria-hidden="true">{expanded ? '−' : '+'}</span>
    </button></h2>
    <div id={id} hidden={!expanded}>{children}</div>
  </section>
}

const sections = { devices: '自动同步', agents: 'Agent 接入', transfer: '手动同步', mcp: 'MCP 接入', gateway: '模型与订阅' }

export function Settings() {
  const { params, go, settings = {}, tools = [], logs = [], call_count, refresh, toast } = useHub()

  const section = Object.hasOwn(sections, params.section) ? params.section : 'devices'
  const [gateway, setGateway] = useState(settings.gateway || '')
  const [model, setModel] = useState(settings.model || '')
  const [apiKey, setApiKey] = useState('')
  const [webdavUrl, setWebdavUrl] = useState(settings.webdav_url || '')
  const [webdavPath, setWebdavPath] = useState(settings.webdav_path || '')
  const [webdavUser, setWebdavUser] = useState(settings.webdav_user || '')
  const [webdavPass, setWebdavPass] = useState('')

  const [saving, setSaving] = useState('')
  const [davBusy, setDavBusy] = useState('')
  const [davMsg, setDavMsg] = useState(null)
  const [extracting, setExtracting] = useState('')
  const [exporting, setExporting] = useState(false)
  const [pendingImport, setPendingImport] = useState(null)
  const [importing, setImporting] = useState(false)
  const [reading, setReading] = useState(false)
  const [tested, setTested] = useState(false)
  const [confirm, setConfirm] = useState('')
  const previewRef = useRef(null)
  const davDirty = webdavUrl !== (settings.webdav_url || '') || webdavPath !== (settings.webdav_path || '') || webdavUser !== (settings.webdav_user || '') || Boolean(webdavPass)
  const gatewayDirty = gateway !== (settings.gateway || '') || model !== (settings.model || '') || Boolean(apiKey)
  const busy = Boolean(saving || davBusy || extracting || importing || reading)
  const locked = busy || Boolean(pendingImport || confirm)
  const canTest = !locked && !davDirty && Boolean(settings.configured || settings.webdav_url)

  useEffect(() => {
    setTested(false)
    setDavMsg(null)
    setConfirm('')
    setPendingImport(current => current?.origin === 'webdav' ? null : current)
  }, [webdavUrl, webdavPath, webdavUser, webdavPass, settings.has_password, settings.webdav_url, settings.webdav_path, settings.webdav_user])

  useEffect(() => { setConfirm('') }, [gateway, model, apiKey, settings.has_key])

  useEffect(() => {
    if (pendingImport || confirm) previewRef.current?.focus()
  }, [pendingImport, confirm])

  useEffect(() => {
    setGateway(settings.gateway || '')
    setModel(settings.model || '')
  }, [settings.gateway, settings.model])

  useEffect(() => {
    setWebdavUrl(settings.webdav_url || '')
    setWebdavPath(settings.webdav_path || '')
    setWebdavUser(settings.webdav_user || '')
  }, [settings.webdav_url, settings.webdav_path, settings.webdav_user])


  async function saveSettings(section, e) {
    e.preventDefault()
    if (locked) return
    setSaving(section)
    try {
      const payload = section === 'webdav'
        ? {
          webdav_url: webdavUrl.trim(),
          webdav_path: webdavPath.trim(),
          webdav_user: webdavUser.trim(),
          ...(webdavPass ? { password: webdavPass } : {}),
        }
        : {
          gateway: gateway.trim(),
          model: model.trim(),
          ...(apiKey ? { key: apiKey } : {}),
        }
      await api('/settings', 'POST', payload)
      if (section === 'webdav') {
        setWebdavUrl(payload.webdav_url)
        setWebdavPath(payload.webdav_path)
        setWebdavUser(payload.webdav_user)
        setWebdavPass('')
        setTested(false)
        setDavMsg(null)
      } else {
        setGateway(payload.gateway)
        setModel(payload.model)
        setApiKey('')
      }
      toast(section === 'webdav' ? 'WebDAV 设置已保存' : 'Magpie 网关设置已保存')
      await refresh()
    } catch (err) {
      toast(err.message, 'error')
    } finally {
      setSaving('')
    }
  }

  async function clearSecret(kind) {
    if (locked) return
    setSaving(kind)
    try {
      await api('/settings', 'POST', kind === 'password' ? { clear_password: true } : { clear_key: true })
      if (kind === 'password') setWebdavPass('')
      else setApiKey('')
      toast(kind === 'password' ? '已清除保存的 WebDAV 口令' : '已清除保存的 API Key')
      await refresh()
    } catch (err) {
      toast(err.message, 'error')
    } finally {
      setSaving('')
    }
  }

  async function exportBundle() {
    if (exporting) return
    setExporting(true)
    try {
      const res = await fetch('/api/bundle', { cache: 'no-store' })
      if (!res.ok) {
        const body = await res.json().catch(() => null)
        throw new Error(body?.error || `导出失败 (${res.status})`)
      }
      const text = await res.text()
      const day = new Date().toISOString().slice(0, 10)
      download(`memory-hub-bundle-${day}.json`, text, 'application/json')
      toast('已导出 Sync Bundle JSON')
    } catch (err) {
      toast(err.message, 'error')
    } finally {
      setExporting(false)
    }
  }

  async function onPickBundle(e) {
    const file = e.target.files?.[0]
    e.target.value = ''
    if (!file || locked) return
    setReading(true)
    try {
      const bundle = JSON.parse(await file.text())
      const preview = await api('/bundle', 'POST', { preview: true, bundle })
      setPendingImport({ origin: 'file', label: file.name, bundle, preview })
      toast('已生成合并预览，请确认后合入')
    } catch (err) {
      toast(err.message || '无法解析 Sync Bundle 文件', 'error')
    } finally {
      setReading(false)
    }
  }

  async function confirmImport() {
    if (!pendingImport || importing) return
    setImporting(true)
    try {
      const res = await api('/bundle', 'POST', { preview: false, bundle: pendingImport.bundle })
      toast(`已合入：新增 ${num(res.added)} · 更新 ${num(res.updated)} · 冲突 ${num(res.conflicts)} · 跳过 ${num(res.skipped)}`)
      if (pendingImport.origin === 'webdav') setDavMsg(null)
      setPendingImport(null)
      await refresh()
    } catch (err) {
      toast(err.message, 'error')
    } finally {
      setImporting(false)
    }
  }

  async function runWebdav(action) {
    if (busy || pendingImport || davDirty || (action !== 'test' && !tested)) return
    if (action === 'push' && confirm !== 'push') return
    if (action === 'test') setTested(false)
    setConfirm('')
    setDavBusy(action)
    setDavMsg(null)
    try {
      const res = await api('/webdav', 'POST', action === 'pull' ? { action, preview: true } : { action })
      if (action === 'pull') {
        if (!res?.bundle || !res?.preview) throw new Error('拉取响应缺少预览数据')
        setPendingImport({ origin: 'webdav', label: 'WebDAV 远端同步包', bundle: res.bundle, preview: res.preview })
        setDavMsg({ tone: 'green', text: '已拉取远端同步包，请核对下方变更。' })
        toast('已拉取 WebDAV 同步包预览')
      } else if (action === 'push') {
        setDavMsg({ tone: 'green', text: '已推送最新 Sync Bundle 至 WebDAV。' })
        toast('WebDAV 推送成功')
      } else {
        setTested(true)
        setDavMsg({ tone: 'green', text: 'WebDAV 连接测试通过。' })
        toast('WebDAV 连接测试通过')
      }
    } catch (err) {
      setDavMsg({ tone: 'rose', text: err.message })
      toast(err.message, 'error')
    } finally {
      setDavBusy('')
    }
  }

  async function runExtract(mode) {
    if (busy || pendingImport || (mode === 'gateway' && (confirm !== 'gateway' || gatewayDirty))) return
    setConfirm('')
    setExtracting(mode)
    try {
      const res = await api('/extract', 'POST', { mode })
      toast(`${mode === 'offline' ? '离线' : '网关'}提炼完成，新增 ${num(res?.added || 0)} 条候选记忆`)
      await refresh()
    } catch (err) {
      toast(err.message, 'error')
    } finally {
      setExtracting('')
    }
  }

  const preview = pendingImport && (
    <section ref={previewRef} tabIndex={-1} className="mh-review stack" aria-label="合并预览">
      <div className="between">
        <strong>合并预览 · {pendingImport.label}</strong>
        <Badge>{pendingImport.origin === 'webdav' ? 'WebDAV 远端' : '本地同步包'}</Badge>
      </div>
      <div className="row mh-stats">
        {Object.entries({ added: '将新增', updated: '将更新', conflicts: '将冲突', skipped: '跳过' }).map(([key, label]) =>
          <span key={key}>{label} <strong>{pendingImport.preview[key] == null ? '—' : num(pendingImport.preview[key])}</strong></span>)}
      </div>
      <div className="row">
        <button className="btn primary" disabled={busy} onClick={confirmImport}><Check size={15} />{importing ? '正在合入…' : '确认合入'}</button>
        <button className="btn" disabled={busy} onClick={() => { setPendingImport(null); setDavMsg(null) }}>取消预览</button>
      </div>
    </section>
  )

  return (
    <div className="mh-tools mh-settings" data-editing={gatewayDirty || davDirty || locked}>
      <Heading title="连接设置" />
      <nav className="settings-tabs" aria-label="连接设置分区">
        {Object.entries(sections).map(([key, name]) =>
          <button key={key} type="button" aria-pressed={section===key}
            onClick={()=>{ go('settings',{section:key}); window.scrollTo(0,0) }}>{name}</button>)}
      </nav>
      <div hidden={section !== 'devices'}><Continuity/></div>
      {section === 'agents' && <AgentAccess key={params.project}/>}
      <div hidden={section !== 'transfer'}>
      <p className="small muted py-3">适合两台电脑无法同时在线时使用。日常导入和已配对设备的更新可在 <button className="settings-link" onClick={()=>go('settings',{section:'devices'})}>自动同步设置</button> 中管理。</p>
      <SettingGroup title="本地同步包" icon={ShieldCheck}>
          <p className="small muted">将项目映射、记忆、版本、冲突和来源摘录保存为 JSON。导入前可预览变化，原始会话只保留在本机。</p>
          <div className="row">
            <button className="btn" disabled={exporting} onClick={exportBundle}><Download size={15} />{exporting ? '导出中…' : '导出 Bundle JSON'}</button>
            <label className="btn cursor-pointer">
              <Upload size={15} />{reading ? '读取中…' : '导入并预览'}
              <input disabled={locked} type="file" accept=".json,application/json" className="sr-only" onChange={onPickBundle} />
            </label>
          </div>
          {pendingImport?.origin === 'file' && preview}
      </SettingGroup>
      <SettingGroup title="WebDAV / NAS 同步" icon={Cloud}>
          <p className="small muted">手动同步 · {settings.configured ? '已保存连接' : '未配置连接'} · {settings.has_password ? '已保存口令' : '未设置口令'}。保存后请先测试连接，推送需另行确认。</p>
          <form className="stack gap-3" onSubmit={e => saveSettings('webdav', e)}>
            <div className="grid gap-3 sm:grid-cols-3">
              <label className="field sm:col-span-2">WebDAV 地址（HTTPS 或本机回环 HTTP）
                <input disabled={locked} type="url" value={webdavUrl} onChange={e => setWebdavUrl(e.target.value)} placeholder="https://nas.example.com/dav/memory-hub/" />
              </label>
              <label className="field">远端文件名
                <input disabled={locked} value={webdavPath} onChange={e => setWebdavPath(e.target.value)} placeholder="memory-hub.json" />
              </label>
            </div>
            <div className="grid gap-3 sm:grid-cols-2">
              <label className="field">用户名
                <input disabled={locked} autoComplete="username" value={webdavUser} onChange={e => setWebdavUser(e.target.value)} placeholder="webdav-user" />
              </label>
              <label className="field">密码 / 应用口令
                <input disabled={locked} type="password" autoComplete="new-password" value={webdavPass} onChange={e => setWebdavPass(e.target.value)} placeholder={settings.has_password ? '已保存，留空保持不变' : '输入口令'} />
              </label>
            </div>
            <div className="row">
              <button type="submit" className="btn" disabled={locked}>{saving === 'webdav' ? '保存中…' : '保存 WebDAV'}</button>
              {settings.has_password && <button type="button" className="btn ghost" disabled={locked} onClick={() => clearSecret('password')}>清除口令</button>}
              <button type="button" className="btn" disabled={!canTest} onClick={() => runWebdav('test')}>{davBusy === 'test' ? '测试中…' : '测试连接'}</button>
              <button type="button" className="btn" disabled={!canTest || !tested} onClick={() => setConfirm('push')}>{davBusy === 'push' ? '推送中…' : '推送'}</button>
              <button type="button" className="btn" disabled={!canTest || !tested} onClick={() => runWebdav('pull')}>{davBusy === 'pull' ? '拉取中…' : '拉取并预览'}</button>
            </div>
          </form>
          {davDirty && <p className="small muted" role="status">有未保存的更改，保存后可测试连接。</p>}
          <p className="small muted">更新已有文件前请先拉取。发现新版本时，确认合入、处理冲突，再拉取一次后推送。服务器不支持强 ETag 时，请换用新文件名。口令仅在服务运行期间有效。</p>
          {davMsg && (
            <div role="status" className="mh-feedback" style={{ background: davMsg.tone === 'green' ? 'var(--green-soft)' : 'var(--rose-soft)', color: davMsg.tone === 'green' ? 'var(--green)' : 'var(--rose)' }}>
              {davMsg.text}
            </div>
          )}
          {pendingImport?.origin === 'webdav' && preview}
          {confirm === 'push' && <div ref={previewRef} tabIndex={-1} className="mh-review stack" role="group" aria-label="确认推送">
            <strong>将本机同步包上传到远端，可能更新已有文件。</strong>
            <code>{settings.webdav_url || '已配置的 WebDAV 目录'} · {settings.webdav_path || 'memory-hub.json'}</code>
            <div className="row"><button className="btn primary" onClick={() => runWebdav('push')}>确认推送</button><button className="btn" onClick={() => setConfirm('')}>取消</button></div>
          </div>}
      </SettingGroup>
      </div>
      <div hidden={section !== 'mcp'}>
      <SettingGroup title="stdio MCP 接入与调用日志" icon={Plug}>
        <div className="row small muted">{num(tools.length)} 个工具 · 累计 {num(call_count ?? logs.length)} 次调用</div>
        <McpSetup/>

        <div>
          <h3 className="mb-2">可用工具</h3>
          {!tools.length ? <p className="small muted">暂无注册工具。</p> : (
            <div className="row gap-1.5">
              {tools.map(t => <Badge key={typeof t === 'string' ? t : t.name} tone="blue">{typeof t === 'string' ? t : t.name}</Badge>)}
            </div>
          )}
        </div>

        <div>
          <h3 className="mb-2">近期调用日志</h3>
          {!logs.length ? (
            <Empty title="暂无 MCP 调用记录" text="客户端成功调用工具后，可在这里核对时间和结果。" />
          ) : (
            <div className="table-wrap">
              <table className="data-table">
                <thead>
                  <tr><th>客户端</th><th>工具</th><th>结果</th><th>时间</th></tr>
                </thead>
                <tbody>
                  {logs.map((entry, idx) => (
                    <tr key={entry.id ?? idx}>
                      <td>{entry.client || '未标识'}</td>
                      <td className="font-mono text-[12.5px]">{entry.tool}</td>
                      <td>
                        {'ok' in entry
                          ? <Badge tone={entry.ok ? 'green' : 'rose'}>{entry.ok ? '成功' : '失败'}</Badge>
                          : <Badge tone="slate">已记录</Badge>}
                      </td>
                      <td className="muted tabular">{time(entry.created_at)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </SettingGroup>
      </div>
      <div hidden={section !== 'gateway'}>
      <ModelSettings gatewayDirty={gatewayDirty}/>
      <SettingGroup title="模型网关" icon={Sparkles}>
        <GatewayStatus />
        <strong>{settings.gateway && settings.model ? '已配置网关' : '尚未配置网关'}</strong>
        <p className="small muted">手动使用网关提炼时，每次最多会发送 20 条已脱敏的候选文本，请网关生成标题。请确认端点可信，调用可能产生费用。</p>
        <form className="stack gap-3" onSubmit={e => saveSettings('gateway', e)}>
          <div className="grid gap-3 md:grid-cols-3">
            <label className="field">网关 Endpoint URL
              <input disabled={locked} type="url" value={gateway} onChange={e => setGateway(e.target.value)} placeholder="https://…/v1" />
            </label>
            <label className="field">模型名称
              <input disabled={locked} value={model} onChange={e => setModel(e.target.value)} placeholder="由用户自行填写" />
            </label>
            <label className="field">API Key（可选）
              <input disabled={locked} type="password" autoComplete="new-password" value={apiKey} onChange={e => setApiKey(e.target.value)} placeholder={settings.has_key ? '已保存，留空保持不变' : '留空即不修改'} />
            </label>
          </div>
          <div className="row">
            <button type="submit" className="btn" disabled={locked}>{saving === 'gateway' ? '保存中…' : '保存网关设置'}</button>
            {settings.has_key && <button type="button" className="btn ghost" disabled={locked} onClick={() => clearSecret('key')}>清除密钥</button>}
            <button type="button" className="btn" disabled={locked} onClick={() => runExtract('offline')}><RefreshCw size={14} className={extracting === 'offline' ? 'animate-spin' : ''} />{extracting === 'offline' ? '提炼中…' : '运行离线提炼'}</button>
            {settings.gateway && settings.model && (
              <button type="button" className="btn" disabled={locked || gatewayDirty} onClick={() => setConfirm('gateway')}>{extracting === 'gateway' ? '调用中…' : '尝试网关提炼'}</button>
            )}
          </div>
        </form>
        {gatewayDirty && <p className="small muted" role="status">有未保存的网关更改。保存配置不会发起调用。</p>}
        {confirm === 'gateway' && <div ref={previewRef} tabIndex={-1} className="mh-review stack" role="group" aria-label="网关费用确认">
          <strong>仅本次发送最多 20 条脱敏候选文本，调用可能产生费用。</strong>
          <code>{settings.gateway} · {settings.model}</code>
          <div className="row"><button className="btn primary" onClick={() => runExtract('gateway')}>确认调用网关</button><button className="btn" onClick={() => setConfirm('')}>取消</button></div>
        </div>}
      </SettingGroup>
      </div>
    </div>
  )
}
