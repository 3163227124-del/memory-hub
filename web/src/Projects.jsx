import React, { useEffect, useMemo, useRef, useState } from 'react'
import {
  AlertTriangle, Copy, Download, FolderCheck,
  FolderX, GitBranch, Layers, MapPin, MessageSquare, Monitor, Pencil, Play,
  Plus, RefreshCw, Sparkles, Wrench,
} from 'lucide-react'
import {
  api, Badge, copy, download, DrawerHead, Empty, enc, ErrorBox, Heading,
  Loading, num, sourceLabels, sourceName, time, useHub, useLoad,
} from './shared.jsx'
import { MemoryList } from './Memory.jsx'

import { Locations } from './Locations.jsx'
import { SourceIcon } from './Sources.jsx'
import './modules.css'

const roleLabels = { user: '用户', assistant: '助手', system: '系统', tool: '工具', reasoning: '推理' }
const projectTabs = ['memories', 'sessions', 'practice', 'handoff', 'rules']

function parseLines(raw) {
  return [...new Set(String(raw || '').split(/\r?\n/).map(s => s.trim()).filter(Boolean))]
}

export function SessionList({ project, source, sourceFilter = '', setSourceFilter, sessionQuery, setSessionQuery }) {
  const { projects = [], sources, open, refresh, toast, version, go } = useHub()
  const [moving, setMoving] = useState('')
  const [offset, setOffset] = useState(0)
  const scope = project ? 'project_id=' + enc(project.id) : 'source=' + enc(source || '')
  const filter = sourceFilter ? '&source=' + enc(sourceFilter) : ''
  const sessionsState = useLoad('/sessions?' + scope + filter + (offset ? '&offset=' + offset : ''), version)
  const paged = offset > 0 || sessionsState.data?.length === 500
  const visibleSessions = useMemo(() => {
    const list = sessionsState.data || []
    const q = sessionQuery.trim().toLowerCase()
    return list.filter(s =>
      (!sourceFilter || s.source === sourceFilter) &&
      (!q || [s.title, s.cwd, s.model, s.external_id].some(v => String(v || '').toLowerCase().includes(q)))
    )
  }, [sessionsState.data, sourceFilter, sessionQuery])

  async function reassign(sessionId, projectId) {
    if (!projectId || moving) return
    setMoving(sessionId)
    try {
      await api(`/sessions/${enc(sessionId)}`, 'POST', { project_id: projectId })
      toast('已调整会话归属项目')
      await refresh()
    } catch (err) {
      toast(err.message, 'error')
    } finally {
      setMoving('')
    }
  }

  return (
    <div className="mh-sessions">
      <div className="row mh-filter">
        <input type="search" className="flex-1" aria-label={project ? '搜索本项目会话' : '搜索来源会话'} placeholder={paged ? '搜索当前页标题、目录或模型' : '搜索会话标题、目录或模型'} value={sessionQuery} onChange={e => setSessionQuery(e.target.value)} />
        <select aria-label="按来源筛选会话" value={project ? sourceFilter : source} onChange={e => {
          setOffset(0)
          if (project) setSourceFilter(e.target.value)
          else if (setSourceFilter) setSourceFilter(e.target.value)
          else go('projects', { source: e.target.value })
        }}>
          {(project || setSourceFilter) && <option value="">全部来源</option>}
          {(project ? Object.keys(project.by_source || {}) : sources.filter(s => s.session_count || s.source === source).map(s=>s.source)).map(src => <option key={src} value={src}>{sourceName(src)}{project ? ' · ' + num(project.by_source[src]) : ''}</option>)}
        </select>
        {paged && <div className="row small">
          <button className="btn" disabled={!offset || sessionsState.loading} onClick={() => setOffset(offset - 500)}>上一页</button>
          第 {offset / 500 + 1} 页
          <button className="btn" disabled={sessionsState.data?.length !== 500} onClick={() => setOffset(offset + 500)}>下一页</button>
        </div>}
      </div>
      {sessionsState.error ? <ErrorBox error={sessionsState.error} retry={sessionsState.retry} /> : sessionsState.loading ? <Loading /> : !visibleSessions.length ? (
        <Empty title="暂无匹配会话" text="切换筛选条件，或执行同步导入更多历史会话。" />
      ) : (
        <section className="mh-session-list">
          {visibleSessions.map(s => (
            <div key={s.id} className="mh-session-row">
              <div className="flex-1 min-w-0">
                <button type="button" className="text-left font-semibold text-[14px] hover:text-[var(--accent-ink)] cursor-pointer block max-w-full [overflow-wrap:anywhere]" onClick={() => open('session', { id: s.id })}>
                  {s.title || s.external_id || s.id}
                </button>
                <div className="row gap-1.5 mt-1 small muted">
                  <SourceIcon id={s.source}/><span>{sourceName(s.source)}</span>
                  <span className="tabular">{s.message_count === 0 ? '仅有摘要' : num(s.message_count) + ' 条消息'}</span>
                  {s.model && <span>{s.model}</span>}
                  {s.device_name && <span>{s.device_name}</span>}
                  {Boolean(s.pinned) && <Badge tone="indigo">已固定</Badge>}
                  <span>{time(s.updated_at)}</span>
                </div>
                {s.cwd && <div title={s.cwd} className="small muted font-mono mt-1 truncate">{s.cwd}</div>}
              </div>
              <div className="row shrink-0">
                <select
                  aria-label={`调整 ${s.title} 所属项目`}
                  className="text-[12.5px] py-1.5 max-w-[160px]"
                  disabled={Boolean(moving)}
                  value={s.project_id}
                  onChange={e => reassign(s.id, e.target.value)}
                >
                  {projects.map(p => <option key={p.id} value={p.id}>{p.id === 'inbox' ? '未归类' : p.name}</option>)}
                </select>
                <button className="btn sm" onClick={() => open('session', { id: s.id })}>查看</button>
              </div>
            </div>
          ))}
        </section>
      )}
    </div>
  )
}

export function Projects() {
  const { params = {}, go } = useHub()
  const [sessionQuery, setSessionQuery] = useState('')
  if (Object.hasOwn(sourceLabels, params.source)) {
    return <div className="mh-tools">
      <Heading title={sourceName(params.source) + ' · 历史会话'} description="全部项目 · 按更新时间排序">
        <button className="btn" onClick={() => go('coverage')}>数据来源</button>
        <button className="btn" onClick={() => go('projects')}>项目目录</button>
      </Heading>
      <SessionList key={params.source} source={params.source} sessionQuery={sessionQuery} setSessionQuery={setSessionQuery} />
    </div>
  }
  return <Directory />
}

function Directory() {
  const { projects = [], params = {}, go, open, setActiveProjectId, version, toast } = useHub()
  const [query, setQuery] = useState('')
  const [tab, setTab] = useState(() => projectTabs.includes(params.tab) ? params.tab : 'sessions')
  const [sessionQuery, setSessionQuery] = useState('')
  const [sourceFilter, setSourceFilter] = useState('')
  const detailRef = useRef(null)
  const previousRow = useRef(null)
  useEffect(() => {
    if (!window.matchMedia('(max-width: 850px)').matches) return
    if (params.id) {
      detailRef.current?.focus({ preventScroll: true })
      // The directory is hidden on narrow screens. Keep the heading below the sticky toolbar.
      window.scrollTo({ top: 0, behavior: 'instant' })
    } else if (previousRow.current) {
      previousRow.current.focus({ preventScroll: true })
      window.scrollTo({ top: previousRow.current.dataset.scrollY || 0, behavior: 'instant' })
    }
  }, [params.id])

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase()
    if (!q) return projects
    return projects.filter(p => [p.name, p.description, ...(p.paths || []), ...(p.aliases || [])].some(v => String(v || '').toLowerCase().includes(q)))
  }, [projects, query])

  const selected = useMemo(() => {
    if (params.id) {
      const exact = projects.find(p => p.id === params.id)
      if (exact) return exact
    }
    return filtered[0] || projects[0] || null
  }, [projects, filtered, params.id])

  useEffect(() => { setSourceFilter('') }, [selected?.id])
  useEffect(() => {
    if (params.tab && projectTabs.includes(params.tab)) setTab(params.tab)
  }, [params.tab])
  useEffect(() => {
    if (selected?.id) setActiveProjectId?.(selected.id)
  }, [selected?.id, setActiveProjectId])

  if (!projects.length) {
    return (
      <div className="mh-tools">
        <Heading title="项目">
          <button className="btn primary" onClick={() => open('project', {})}><Plus />新建项目</button>
        </Heading>
        <Empty title="暂无项目" text="检查本机数据来源，或新建项目规则。"><button className="btn" onClick={() => go('coverage')}>数据来源</button></Empty>
      </div>
    )
  }

  return (
    <div className="mh-tools">
      <Heading title="项目">
        <button className="btn" onClick={() => open('project', {})}><Plus />新建项目</button>
      </Heading>

      <div className="projects-layout" data-detail={Boolean(params.id && selected)}>
        <aside className="mh-directory">
          <div className="relative">
            <input type="search" className="w-full" aria-label="筛选项目" placeholder="搜索项目、路径或别名" value={query} onChange={e => setQuery(e.target.value)} />
          </div>
          <div className="stack project-list overflow-y-auto">
            {!filtered.length ? (
              <div className="small muted py-6 text-center">无匹配项目</div>
            ) : filtered.map(p => {
              const isSelected = selected?.id === p.id
              const label = p.id === 'inbox' ? '未归类 (Inbox)' : p.name
              const chars = Array.from(label)
              const suffix = chars.length > 10 ? chars.splice(-5).join('') : ''
              return (
                <button
                  key={p.id}
                  type="button"
                  className={`project-item ${isSelected ? 'selected' : ''}`}
                  aria-current={isSelected ? 'true' : undefined}
                  onClick={event => {
                    previousRow.current = event.currentTarget
                    previousRow.current.dataset.scrollY = window.scrollY
                    setSourceFilter('')
                    go('projects', { id: p.id })
                  }}
                >
                  <div className="flex w-full min-w-0 flex-nowrap items-center justify-between gap-2">
                    <strong title={label} className="project-name flex-1 truncate text-[13.5px]"><span>{chars.join('')}</span>{suffix && <span>{suffix}</span>}</strong>
                    <span className="small muted tabular shrink-0 whitespace-nowrap">{num(p.session_count)} 会话</span>
                  </div>
                  <div className="row project-sources small muted min-w-0">
                    <span>{num(p.memory_count)} 条记忆</span>
                    {Object.entries(p.by_source || {}).slice(0, 4).map(([src, n]) => (
                      <span key={src} title={sourceName(src)+' · '+n+' 个会话'}><SourceIcon id={src}/>{n}</span>
                    ))}
                  </div>
                </button>
              )
            })}
          </div>
        </aside>

        {selected ? (
          <section ref={detailRef} tabIndex={-1} className="mh-detail" aria-label="项目详情">
            <button className="btn mh-back" onClick={() => go('projects')}>返回项目目录</button>
            <article className="stack mh-project-head">
              <div className="between items-start">
                <div className="stack gap-1 min-w-0 flex-1">
                  <div className="row gap-2 min-w-0">
                    <h2 title={selected.id === 'inbox' ? '未归类 (Inbox)' : selected.name} className="text-[19px] font-bold truncate min-w-0 max-w-full">{selected.id === 'inbox' ? '未归类 (Inbox)' : selected.name}</h2>

                  </div>
                  {selected.description && <p className="muted text-[13.5px] [overflow-wrap:anywhere]">{selected.description}</p>}
                </div>
                <div className="row">
                  {selected.id !== 'inbox' && (
                    <button className="btn" onClick={() => open('project', { project: selected })}><Pencil size={14} />编辑规则</button>
                  )}
                </div>
              </div>

              <details key={selected.id}>
                <summary>项目目录与定位</summary>
                <Locations key={version} projectId={selected.id} />
              </details>
              {!!selected.git_remote && (
                <div className="small muted row gap-1.5 [overflow-wrap:anywhere]"><GitBranch size={14} /><span>{selected.git_remote}</span></div>
              )}
            </article>

            <div className="tabs self-start" role="tablist" aria-label="项目视图">
              <button role="tab" aria-selected={tab === 'memories'} className={tab === 'memories' ? 'active' : ''} onClick={() => setTab('memories')}><Layers size={14} />记忆 ({num(selected.memory_count)})</button>
              <button role="tab" aria-selected={tab === 'sessions'} className={tab === 'sessions' ? 'active' : ''} onClick={() => setTab('sessions')}><MessageSquare size={14} />历史会话 ({num(selected.session_count)})</button>
              <button role="tab" aria-selected={tab === 'practice'} className={tab === 'practice' ? 'active' : ''} onClick={() => setTab('practice')}><Wrench size={14} />工作流与踩坑</button>
              <button role="tab" aria-selected={tab === 'handoff'} className={tab === 'handoff' ? 'active' : ''} onClick={() => setTab('handoff')}><Play size={14} />一键接续</button>
              <button role="tab" aria-selected={tab === 'rules'} className={tab === 'rules' ? 'active' : ''} onClick={() => setTab('rules')}><MapPin size={14} />关联路径与设备</button>
            </div>

            {tab === 'sessions' && <SessionList key={selected.id} sessionQuery={sessionQuery} setSessionQuery={setSessionQuery} project={selected} sourceFilter={sourceFilter} setSourceFilter={setSourceFilter} />}

            {tab === 'memories' && <MemoryList projectId={selected.id} />}
            {tab === 'practice' && <MemoryList projectId={selected.id} practice />}
            {tab === 'handoff' && <ResumePackView key={selected.id} projectId={selected.id} embedded />}

            {tab === 'rules' && (
              <article className="stack mh-rules">
                <div>
                  <h3 className="mb-2">工作目录与路径 ({selected.paths?.length || 0})</h3>
                  {!selected.paths?.length ? <p className="small muted">尚未绑定本地目录规则。</p> : (
                    <div className="stack gap-1.5">
                      {selected.paths.map(path => (
                        <div key={path} className="between rounded-lg bg-[var(--soft)] px-3 py-2 font-mono text-[12.5px] [overflow-wrap:anywhere]">
                          <span className="min-w-0 flex-1">{path}</span>
                          <button className="btn ghost sm shrink-0" onClick={() => copy(path, toast)}><Copy size={13} />复制</button>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
                <div>
                  <h3 className="mb-2 row gap-1.5"><Monitor size={15} />关联设备 ({selected.devices?.length || 0})</h3>
                  {!selected.devices?.length ? <p className="small muted">尚未记录关联设备。</p> : (
                    <div className="row gap-1.5">{selected.devices.map(d => <Badge key={d} tone="slate">{d}</Badge>)}</div>
                  )}
                </div>
                <div>
                  <h3 className="mb-2">别名映射 ({selected.aliases?.length || 0})</h3>
                  {!selected.aliases?.length ? <p className="small muted">尚未设置目录名或项目别名。</p> : (
                    <div className="row gap-1.5">{selected.aliases.map(a => <Badge key={a} tone="indigo">{a}</Badge>)}</div>
                  )}
                </div>
                <div className="rounded-xl bg-[var(--soft)] p-3 small muted">
                  归属匹配优先级：手动别名 / 路径规则 → Git Remote → 归一化目录名 → 未归类 (Inbox)。
                </div>
              </article>
            )}
          </section>
        ) : <Empty title="请选择一个项目" />}
      </div>
    </div>
  )
}

export function ProjectEditor({ project }) {
  const { projects = [], close, refresh, go, toast } = useHub()
  const editing = Boolean(project?.id)
  const [name, setName] = useState(project?.name || '')
  const [description, setDescription] = useState(project?.description || '')
  const [paths, setPaths] = useState((project?.paths || []).join('\n'))
  const [aliases, setAliases] = useState((project?.aliases || []).join('\n'))
  const [targetId, setTargetId] = useState('')
  const [confirmMerge, setConfirmMerge] = useState(false)
  const [busy, setBusy] = useState(false)

  const mergeCandidates = projects.filter(p => p.id !== 'inbox' && p.id !== project?.id)

  async function submit(e) {
    e.preventDefault()
    if (busy) return
    if (!name.trim()) return toast('请输入项目名称', 'error')
    setBusy(true)
    try {
      const payload = {
        name: name.trim(),
        description: description.trim(),
        paths: parseLines(paths),
        aliases: parseLines(aliases),
      }
      const saved = await api(editing ? `/projects/${enc(project.id)}` : '/projects', 'POST', payload)
      toast(editing ? '项目规则已保存' : `已创建项目「${saved?.name || payload.name}」`)
      await refresh()
      close()
      if (!editing && saved?.id) go('projects', { id: saved.id })
    } catch (err) {
      toast(err.message, 'error')
    } finally {
      setBusy(false)
    }
  }

  async function merge() {
    if (!targetId || busy) return
    setBusy(true)
    try {
      const merged = await api(`/projects/${enc(project.id)}`, 'POST', { action: 'merge', target_id: targetId })
      toast('已合并项目会话与记忆')
      await refresh()
      close()
      go('projects', { id: merged?.id || targetId })
    } catch (err) {
      toast(err.message, 'error')
      setBusy(false)
    }
  }

  return (
    <>
      <DrawerHead title={editing ? `编辑项目 · ${project.name}` : '新建项目'}>
        <p className="small muted mt-1">保存路径或别名规则后，未固定的历史会话将立即重新归属。</p>
      </DrawerHead>
      <div className="drawer-body stack mh-tools">
        <form className="stack" onSubmit={submit}>
          <label className="field">项目名称
            <input data-focus required value={name} onChange={e => setName(e.target.value)} placeholder="例如 memory-hub" />
          </label>
          <label className="field">项目目标 / 描述
            <textarea rows={3} value={description} onChange={e => setDescription(e.target.value)} placeholder="简述目标与当前阶段，会出现在接续包中" />
          </label>
          <label className="field">工作目录路径（每行一条）
            <textarea rows={4} className="font-mono text-[12.5px]" value={paths} onChange={e => setPaths(e.target.value)} placeholder="C:\repo\my-project" />
          </label>
          <label className="field">别名规则（每行一条）
            <textarea rows={3} value={aliases} onChange={e => setAliases(e.target.value)} placeholder="匹配目录名或旧项目名称" />
          </label>
          <div className="row">
            <button type="submit" className="btn primary" disabled={busy}>{busy ? '正在保存…' : editing ? '保存规则' : '创建项目'}</button>
            <button type="button" className="btn" disabled={busy} onClick={close}>取消</button>
          </div>
        </form>

        {editing && project.id !== 'inbox' && !!mergeCandidates.length && (
          <section className="stack mh-rules">
            <strong>合并到其他项目</strong>
            <p className="small muted">将当前项目的全部会话、记忆、冲突、路径与别名并入目标项目，原项目记录会被移除。</p>
            <label className="field">目标项目
              <select value={targetId} onChange={e => { setTargetId(e.target.value); setConfirmMerge(false) }}>
                <option value="">选择目标项目…</option>
                {mergeCandidates.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
              </select>
            </label>
            {!confirmMerge ? (
              <button type="button" className="btn self-start" disabled={!targetId || busy} onClick={() => setConfirmMerge(true)}>合并项目</button>
            ) : (
              <div className="row">
                <p role="status">将「{project.name}」的 {num(project.session_count)} 个会话、{num(project.memory_count)} 条记忆及相关冲突、{project.paths?.length || 0} 条路径和 {project.aliases?.length || 0} 条别名移至「{mergeCandidates.find(p => p.id === targetId)?.name}」。合并后移除原项目。</p>
                <button type="button" className="btn danger" disabled={busy} onClick={merge}>{busy ? '合并中…' : '确认合并'}</button>
                <button type="button" className="btn" disabled={busy} onClick={() => setConfirmMerge(false)}>取消</button>
              </div>
            )}
          </section>
        )}
      </div>
    </>
  )
}

function MessageBubble({ message, session, highlighted }) {
  const { open, toast } = useHub()
  const [expanded, setExpanded] = useState(highlighted)
  const content = String(message.content || '')
  const long = content.length > 900
  const shown = long && !expanded ? content.slice(0, 900) + '…' : content
  const role = message.role || 'assistant'
  const roleTone = role === 'user' ? 'indigo' : role === 'assistant' ? 'green' : 'slate'

  return (
    <article data-message-id={message.id} className={`msg-card ${role} ${highlighted ? 'highlighted' : ''}`}>
      <div className="between mb-2">
        <div className="row gap-1.5">
          <Badge tone={roleTone}>{roleLabels[role] || role}</Badge>
          <span className="small muted tabular">#{message.seq}</span>
          {message.timestamp && <span className="small muted">{time(message.timestamp)}</span>}
        </div>
        <div className="row gap-1">
          <button type="button" className="btn ghost sm" onClick={() => copy(content, toast)}><Copy size={13} />复制</button>
          <button
            type="button"
            className="btn ghost sm"
            onClick={() => open('memory', {
              seed: {
                project_id: session.project_id === 'inbox' ? null : session.project_id,
                scope: session.project_id === 'inbox' ? 'global' : 'project',
                category: session.project_id === 'inbox' ? 'personal' : 'project',
                status: 'candidate',
                title: (session.title || '会话提炼').slice(0, 48),
                content: content.slice(0, 1200),
                source_session_id: session.id,
                source_message_id: message.id,
                source_excerpt: content.slice(0, 400),
              },
            })}
          >
            <Sparkles size={13} />存为记忆
          </button>
        </div>
      </div>
      {message.tool_summary && <div className="small muted font-mono mb-2 px-2 py-1 rounded bg-[var(--soft)]">{message.tool_summary}</div>}
      <div className="whitespace-pre-wrap text-[13.5px] leading-relaxed">{shown}</div>
      {long && (
        <button type="button" className="btn ghost sm mt-2" onClick={() => setExpanded(v => !v)}>
          {expanded ? '收起长消息' : `展开全部 (${num(content.length)} 字)`}
        </button>
      )}
    </article>
  )
}

export function SessionDrawer({ id, messageId }) {
  const { projects = [], refresh, toast, version } = useHub()
  const state = useLoad(id ? `/sessions/${enc(id)}` : null, version)
  const [filter, setFilter] = useState('')
  const [moving, setMoving] = useState(false)
  const bodyRef = useRef()

  const session = state.data
  const messages = useMemo(() => {
    const list = session?.messages || []
    const q = filter.trim().toLowerCase()
    if (!q) return list
    return list.filter(m => String(m.content || '').toLowerCase().includes(q) || String(m.tool_summary || '').toLowerCase().includes(q))
  }, [session?.messages, filter])

  useEffect(() => {
    if (!messageId || !bodyRef.current || !messages.length || filter) return
    const el = bodyRef.current.querySelector(`[data-message-id="${CSS.escape(String(messageId))}"]`)
    if (!el) return
    const body = bodyRef.current
    const align = () => {
      const target = el.getBoundingClientRect()
      const inset = Math.max(16, (body.clientHeight - target.height) / 2)
      body.scrollTop += target.top - body.getBoundingClientRect().top - inset
    }
    align()
    // The location check can grow the toolbar after the timeline has rendered.
    const toolbar = bodyRef.current.querySelector('.mh-filter')
    if (!toolbar?.querySelector('.hub-locations[role="status"]') || !window.MutationObserver) return
    const observer = new MutationObserver(() => {
      if (toolbar.querySelector('.hub-locations[role="status"]')) return
      observer.disconnect()
      if (bodyRef.current) align()
    })
    observer.observe(toolbar, { childList: true, subtree: true })
    return () => observer.disconnect()
  }, [messageId, messages, filter])

  async function move(projectId) {
    if (!session || moving) return
    setMoving(true)
    try {
      await api(`/sessions/${enc(session.id)}`, 'POST', { project_id: projectId })
      toast('已更新会话归属项目')
      await refresh()
    } catch (err) {
      toast(err.message, 'error')
    } finally {
      setMoving(false)
    }
  }

  return (
    <>
      <DrawerHead title={session?.title || '历史会话'}>
        {session && (
          <div className="row gap-1.5 mt-1.5 small muted">
            <Badge tone="blue">{sourceName(session.source)}</Badge>
            <span>{num(session.message_count)} 条消息</span>
            {session.device_name && <span>{session.device_name}</span>}
            {session.model && <span>{session.model}</span>}
            <span>{time(session.updated_at)}</span>
          </div>
        )}
      </DrawerHead>
      <div ref={bodyRef} className="drawer-body stack mh-tools mh-timeline">
        {state.error ? <ErrorBox error={state.error} retry={state.retry} /> : state.loading ? <Loading /> : !session ? <Empty title="未找到该会话" /> : (
          <>
            <div className="stack mh-filter">
              <div className="grid gap-2 sm:grid-cols-2">
                <label className="field">归属项目
                  <select data-focus disabled={moving} value={session.project_id} onChange={e => move(e.target.value)}>
                    {projects.map(p => <option key={p.id} value={p.id}>{p.id === 'inbox' ? '未归类' : p.name}</option>)}
                  </select>
                </label>
                <label className="field">筛选会话消息
                  <input type="search" placeholder="输入关键词定位" value={filter} onChange={e => setFilter(e.target.value)} />
                </label>
              </div>
              <Locations key={version} sessionId={id} />
            </div>

            {messageId && !filter && !messages.some(m => String(m.id) === String(messageId)) && <p role="status">本机未找到指定消息，已打开会话。</p>}
            {!session.messages?.length ? <Empty title="仅有摘要，本机没有会话正文" text={session.summary || session.title} /> : !messages.length ? <Empty title="没有匹配的消息" /> : (
              <div className="stack gap-2.5">
                {messages.map(m => (
                  <MessageBubble key={m.id} message={m} session={session} highlighted={String(m.id) === String(messageId)} />
                ))}
              </div>
            )}
          </>
        )}
      </div>
    </>
  )
}

function MemoryCards({ items = [], tone = 'indigo', emptyText }) {
  const { open } = useHub()
  if (!items.length) return <p className="small muted">{emptyText}</p>
  return (
    <div className="stack gap-2">
      {items.map(m => (
        <button key={m.id} type="button" className="mh-memory" onClick={() => open('memory', { id: m.id })}>
          <div className="between mb-1">
            <strong className="text-[13.5px] min-w-0 flex-1 [overflow-wrap:anywhere]">{m.title}</strong>
            <div className="row gap-1 shrink-0">
              <Badge tone={tone}>v{m.rev_no ?? m.rev_count ?? 1}</Badge>
              {m.source && <Badge tone="slate">{sourceName(m.source)}</Badge>}
            </div>
          </div>
          <p className="small muted line-clamp-3 [overflow-wrap:anywhere] whitespace-pre-wrap">{m.content}</p>
        </button>
      ))}
    </div>
  )
}

function ResumePackView({ projectId, embedded = false, preview = false, onReady, retryRef }) {
  const { open, toast, version, go } = useHub()
  const [compact, setCompact] = useState(() => window.matchMedia('(max-width: 700px)').matches)
  useEffect(() => {
    const media = window.matchMedia('(max-width: 700px)')
    const update = () => setCompact(media.matches)
    media.addEventListener('change', update)
    return () => media.removeEventListener('change', update)
  }, [])
  const [fallback, setFallback] = useState('')
  useEffect(() => setFallback(''), [projectId])
  async function copyText(value) {
    try {
      await navigator.clipboard.writeText(value)
      setFallback('')
      toast('已复制到剪贴板')
    } catch {
      setFallback(value)
    }
  }
  const [tab, setTab] = useState(preview ? 'prompt' : 'structured')
  const packState = useLoad(projectId ? `/resume/${enc(projectId)}` : null, version)
  const pack = packState.data
  const ready = Boolean(pack)

  useEffect(() => {
    if (retryRef) retryRef.current = packState.retry
  })
  useEffect(() => {
    onReady?.(ready)
  }, [ready, onReady])

  const promptText = pack?.prompt || pack?.markdown || ''
  const jsonText = pack ? JSON.stringify(pack, null, 2) : ''

  return (
    <div className="stack min-w-0">
      {packState.error && <ErrorBox error={packState.error} retry={packState.retry} />}
      {packState.loading ? <Loading /> : !pack ? null : (
        <>
          <p className="small muted">这里可导出包含会话摘录的完整说明。想让新对话直接读取已生效的记忆？ <button className="settings-link" onClick={() => go('settings',{section:'agents',project:projectId})}>接入 Agent</button></p>
          <section className="between mh-pack-toolbar">
            <div className="tabs" role="tablist" aria-label="接续包视图">
              <button role="tab" aria-selected={tab === 'structured'} className={tab === 'structured' ? 'active' : ''} onClick={() => setTab('structured')}>项目概览</button>
              <button role="tab" aria-selected={tab === 'prompt'} className={tab === 'prompt' ? 'active' : ''} onClick={() => setTab('prompt')}>接续说明</button>
              <button role="tab" aria-selected={tab === 'markdown'} className={tab === 'markdown' ? 'active' : ''} onClick={() => setTab('markdown')}>Markdown</button>
              <button role="tab" aria-selected={tab === 'json'} className={tab === 'json' ? 'active' : ''} onClick={() => setTab('json')}>JSON 载荷</button>
            </div>
            <div className="row">
              {embedded && <button className="btn" onClick={packState.retry}><RefreshCw size={14} />刷新</button>}
              <button className="btn" onClick={() => copyText(promptText)}><Copy size={15} />复制接续说明</button>
              <details key={String(compact)} open={!compact} className="mh-export">
                <summary>更多导出</summary>
                <div className="row">
                  <button className="btn" onClick={() => copyText(pack.markdown || '')}><Copy size={15} />复制 Markdown</button>
                  <button className="btn" onClick={() => download(`${pack.project?.name || 'project'}-handoff.md`, pack.markdown || '', 'text/markdown')}><Download size={15} />导出 .md</button>
                </div>
              </details>
            </div>
          </section>

          {fallback && <label className="field" role="status">剪贴板不可用，请选择全文手动复制
            <textarea readOnly autoFocus rows={6} onFocus={e => e.target.select()} value={fallback} />
          </label>}
          {tab === 'structured' && (
            <div className="mh-pack">
              <div className="mh-report">
                <article className="stack resume-lead">
                  <div className="between">
                    <h2>{pack.project?.name} · 目标与进度</h2>
                    <span className="small muted">生成于 {time(pack.generated_at)}</span>
                  </div>
                  <p className="text-[14px] [overflow-wrap:anywhere]">{pack.goal}</p>
                  <div className="muted small">{pack.progress}</div>
                  {!!pack.conflicts?.length && (
                    <div className="rounded-xl border border-[color-mix(in_srgb,var(--rose)_32%,transparent)] bg-[var(--rose-soft)] p-3 between">
                      <span className="row gap-2 text-[var(--rose)] text-[13px]"><AlertTriangle size={16} />存在 {pack.conflicts.length} 处待裁决冲突，相关结论已从推荐中排除。</span>
                      <button className="btn danger sm" onClick={() => go('conflicts')}>前往裁决</button>
                    </div>
                  )}
                  {!!pack.next_steps?.length && (
                    <div className="resume-next">
                      <h3 className="mb-2">建议下一步</h3>
                      <ul className="stack gap-1.5 list-disc pl-5 text-[13.5px]">
                        {pack.next_steps.map((s, i) => <li key={i} className="[overflow-wrap:anywhere]">{s}</li>)}
                      </ul>
                    </div>
                  )}
                </article>

                <article className="stack">
                  <div className="between"><h3>关键决策与已验证工作流</h3><Badge tone="green">{num((pack.decisions?.length || 0) + (pack.workflows?.length || 0))}</Badge></div>
                  <MemoryCards items={[...(pack.decisions || []), ...(pack.workflows || [])]} tone="green" emptyText="暂无已验证决策或工作流。" />
                </article>

                <article className="stack">
                  <div className="between"><h3>当前待办</h3><Badge tone="amber">{num(pack.tasks?.length || 0)}</Badge></div>
                  <MemoryCards items={pack.tasks} tone="amber" emptyText="暂无待办任务记录。" />
                </article>

                <article className="stack">
                  <div className="between"><h3>失败经验</h3><Badge tone="rose">{num(pack.failures?.length || 0)}</Badge></div>
                  <MemoryCards items={pack.failures} tone="rose" emptyText="暂无失败记录。" />
                </article>

                <article className="stack">
                  <div className="between"><h3>最近会话摘要</h3><Badge tone="indigo">{num(pack.sessions?.length || 0)}</Badge></div>
                  {!pack.sessions?.length ? <p className="small muted">暂无历史会话。</p> : (
                    <div className="divide-y divide-[var(--line)]">
                      {pack.sessions.map(s => (
                        <button key={s.id} type="button" className="w-full py-3 first:pt-1 last:pb-1 text-left hover:text-[var(--accent-ink)] transition-colors cursor-pointer block" onClick={() => open('session', { id: s.id })}>
                          <div className="between">
                            <strong className="text-[13.5px] min-w-0 flex-1 [overflow-wrap:anywhere]">{s.title}</strong>
                            <div className="row gap-1.5 shrink-0">
                              <Badge tone="blue">{sourceName(s.source)}</Badge>
                              <span className="small muted">{time(s.updated_at)}</span>
                            </div>
                          </div>
                          {s.summary && <p className="small muted mt-1 line-clamp-2 [overflow-wrap:anywhere]">{s.summary}</p>}
                        </button>
                      ))}
                    </div>
                  )}
                </article>

                {!!pack.sources?.length && (
                  <article className="stack">
                    <h3>来源索引 ({num(pack.sources.length)})</h3>
                    <div className="table-wrap">
                      <table className="data-table">
                        <thead>
                          <tr><th>记忆</th><th>版本</th><th>来源</th><th>关联会话</th></tr>
                        </thead>
                        <tbody>
                          {pack.sources.map((src, i) => (
                            <tr key={i}>
                              <td><button className="btn ghost sm" onClick={() => open('memory', { id: src.memory_id })}>{src.memory_id.slice(0, 8)}…</button></td>
                              <td className="tabular">v{src.rev_no}</td>
                              <td><Badge tone="slate">{sourceName(src.source)}</Badge></td>
                              <td>{src.session_id ? <button className="btn ghost sm" onClick={() => open('session', { id: src.session_id, messageId: src.message_id })}>查看会话</button> : <span className="muted">无关联会话</span>}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </article>
                )}
              </div>
              <aside className="stack mh-files">
                <div className="between"><h3>相关文件路径与工作目录</h3><Badge tone="blue">{num(pack.paths?.length || 0)}</Badge></div>
                {!pack.paths?.length ? <p className="small muted">未提取到文件路径或工作目录。</p> : (
                  <div className="stack gap-2">
                    {[...pack.paths].sort((a, b) => Number(a.exists) - Number(b.exists)).map(p => (
                      <div key={p.path} className="mh-file">
                        {p.exists ? <FolderCheck size={16} className="shrink-0 text-[var(--green)]" /> : <FolderX size={16} className="shrink-0 text-[var(--amber)]" />}
                        <div className="flex-1 min-w-0">
                          <div className="font-mono text-[12px] [overflow-wrap:anywhere]">{p.path}</div>
                          <div className="row gap-1.5 mt-1">
                            <Badge tone={p.exists ? 'green' : 'amber'}>{p.exists ? '本机可用' : '本机未找到'}</Badge>
                            {p.kind && <Badge tone="slate">{p.kind}</Badge>}
                            {p.device_name && <span className="small muted">{p.device_name}</span>}
                          </div>
                        </div>
                        <button className="btn ghost sm shrink-0" aria-label={`复制路径 ${p.path}`} onClick={() => copy(p.path, toast)}><Copy size={13} /></button>
                      </div>
                    ))}
                  </div>
                )}
              </aside>
            </div>
          )}

          {tab === 'prompt' && <pre className="code-block" aria-label="接续说明全文">{promptText}</pre>}
          {tab === 'markdown' && (
            <article className="stack">
              <div className="between">
                <h3>Markdown 接续文档</h3>
                <button className="btn sm" onClick={() => copyText(pack.markdown || '')}><Copy size={13} />复制</button>
              </div>
              <pre className="code-block">{pack.markdown}</pre>
            </article>
          )}

          {tab === 'json' && (
            <article className="stack">
              <div className="between">
                <h3>结构化 JSON 载荷</h3>
                <div className="row">
                  <button className="btn sm" onClick={() => copyText(jsonText)}><Copy size={13} />复制 JSON</button>
                  <button className="btn sm" onClick={() => download(`${pack.project?.name || 'project'}-handoff.json`, jsonText, 'application/json')}><Download size={13} />导出 .json</button>
                </div>
              </div>
              <pre className="code-block">{jsonText}</pre>
            </article>
          )}
        </>
      )}
    </div>
  )
}

export function Handoff({ recent = [] }) {
  const { projects = [], params = {}, go, setActiveProjectId } = useHub()
  const [packReady, setPackReady] = useState(false)
  const retryRef = useRef(null)

  const selectedId = projects.some(p => p.id === params.id) ? params.id : recent[0]?.id || ''

  useEffect(() => {
    if (selectedId) setActiveProjectId?.(selectedId)
  }, [selectedId, setActiveProjectId])

  if (!projects.length) {
    return (
      <div className="mh-tools">
        <Heading title="接续中心" />
        <Empty title="暂无可接续的项目" text="请先导入本机历史会话或新建项目。"><button className="btn" onClick={() => go('projects')}>项目目录</button></Empty>
      </div>
    )
  }

  return (
    <div className="mh-tools">
      <Heading title="接续中心">
        <select aria-label="选择项目" className="flex-1 min-w-0 sm:flex-none sm:max-w-[360px]" value={selectedId} onChange={e => go('handoff', { ...params, id: e.target.value })}>
          <option value="" disabled>选择项目</option>
          {projects.map(p => <option key={p.id} value={p.id}>{p.id === 'inbox' ? '未归类 (Inbox)' : p.name} ({num(p.session_count)} 会话)</option>)}
        </select>
        <button className="btn" disabled={!selectedId || !packReady} onClick={() => retryRef.current?.()}><RefreshCw size={15} />刷新</button>
      </Heading>
      {selectedId ? <ResumePackView projectId={selectedId} preview={params.view === 'prompt'} onReady={setPackReady} retryRef={retryRef} /> : <Empty title="请选择要接续的项目" text="选择后可查看项目目标、下一步和本机文件。" />}
    </div>
  )
}
