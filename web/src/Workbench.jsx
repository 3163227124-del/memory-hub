import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { ArrowLeft, ArrowDown, ArrowUp, Check, Copy, FolderOpen, Plus, Trash2, History, FileText, Pencil, Search, X, CheckCheck, ArrowUpRight, BookOpen, SlidersHorizontal, Layers, ListChecks, UserRound, Workflow, TriangleAlert } from 'lucide-react'
import { SourceIcon } from './Sources.jsx'
import { SessionList } from './Projects.jsx'
import { api, cx, Empty, ErrorBox, Heading, Loading, num, optionalSources, sourceLabels, sourceOrder, time, useHub, useLoad } from './shared.jsx'
import { actions, availableActions, categories, Evidence, MemoryForm, Revisions, Status, statuses } from './Memory.jsx'
import './workbench.css'

const kinds = { personal: UserRound, project: Layers, task: ListChecks, failure: TriangleAlert, workflow: Workflow }
const tools = { edit: Pencil, approve: Check, forget: Trash2, reject: X, supersede: Copy, restore: History }
const editable = m => ['active','candidate'].includes(m.status)
const sourceKey = memory => memory.source || 'manual'
const blank = { source: '', project: '', scope: '', category: '', status: '', q: '' }
const options = labels => Object.entries(labels).map(([key, label]) => <option key={key} value={key}>{label}</option>)

export function indexSources(memories, sources) {
  const labels = { ...sourceLabels }
  // Only show optional adapters once intentionally connected or represented by a received memory.
  for (const id of optionalSources) {
    if (!sources.some(row=>row.source === id) && !memories.some(row=>row.source === id)) delete labels[id]
  }
  const counts = new Map()
  const unique = new Map(memories.map(m => [m.id, m]))
  for (const { source } of sources) labels[source] ??= source
  for (const m of unique.values()) {
    const key = sourceKey(m)
    labels[key] ??= key
    counts.set(key, (counts.get(key) || 0) + 1)
  }
  labels.manual = '手动 / 未关联'
  return { labels, counts, rows: [...unique.values()] }
}

export function filterRows(rows, filters, names, labels, disputed) {
  const { source, project, scope, status, category } = filters
  const q = filters.q.trim().toLowerCase()
  return rows.filter(m => (!source || sourceKey(m) === source)
    && (!project || m.project_id === project) && (!scope || m.scope === scope)
    && (!category || m.category === category)
    && (!status || (status === 'conflict' ? disputed.has(m.id) : m.status === status))
    && (!q || [m.title, m.content, m.topic_key, m.source_excerpt, names[m.project_id], labels[sourceKey(m)]]
      .some(text => text?.toLowerCase().includes(q))))
}

function Inspector({ memory, project, source, back, backRef }) {
  const { version, refresh, open, go } = useHub()
  const [tab, setTab] = useState('详情')
  const [form, setForm] = useState(null)
  const body = useRef(null)
  useLayoutEffect(() => {
    if (form) body.current.querySelector('input,select:not(:disabled),textarea')?.focus({preventScroll:true})
  }, [form])
  const history = useLoad(tab === '版本' ? `/memories/${encodeURIComponent(memory.id)}` : null, version)
  const cancel = () => setForm(null)
  function edit(action, revision) {
    setForm({ action, revision, memory: revision ? history.data : memory })
  }
  return <section className="inspector" aria-label="记忆详情" onKeyDown={e => {
    if (e.key === 'Escape') form ? cancel() : back()
  }}>
    <div className="inspect-tabs">
      <button className="back-list" ref={backRef} onClick={back}><ArrowLeft/>返回列表</button>
      {['详情','原文','版本'].map(name => {
        const Icon = {详情: BookOpen, 原文: FileText, 版本: History}[name]
        return <button key={name} aria-pressed={!form && tab === name} onClick={() => {cancel(); setTab(name)}}><Icon/>{name}</button>
      })}
    </div>
    <div ref={body} className="inspect-body stack" key={form?.action || tab}>
      {form ? <MemoryForm {...form} cancel={cancel} saved={() => {cancel(); refresh()}}/> : <>
        <div className="inspect-header">
          <div className="inspect-summary row small muted"><Status value={memory.status}/><span>{categories[memory.category]}</span>
            <time title={memory.updated_at}>{time(memory.updated_at)}</time>
          </div>
          <h2>{memory.title}</h2>
        </div>
        {tab === '版本' ? history.error ? <ErrorBox error={history.error} retry={history.retry}/> : !history.data ? <Loading/> :
          <Revisions memory={history.data} onRevert={r => edit('revert', r)}/> : <>
          {tab === '详情' && <div className="whitespace-pre-wrap">{memory.content}</div>}
          <div className="origin-line">
            <span><SourceIcon id={sourceKey(memory)}/>{source}</span>
            {memory.project_id ? <button onClick={()=>go('projects',{id:memory.project_id})} title={project}><FolderOpen/><span className="truncate">{project}</span><ArrowUpRight/></button> : <span>全局</span>}
            <button onClick={()=>setTab('版本')} title="查看版本历史"><History/>v{memory.rev_count}</button>
          </div>
          {memory.superseded_by_id && <button className="btn" onClick={() => open('memory',{id:memory.superseded_by_id})}>查看替代记忆</button>}
          <Evidence memory={memory} original={tab === '原文'}/>
          <details className="record-info">
            <summary>记录信息</summary>
            <dl className="memory-meta">
              <dt>主题</dt><dd>{memory.topic_key || '未设置'}</dd>
              {memory.agent_tag && <><dt>智能体</dt><dd>{memory.agent_tag}</dd></>}
              {memory.device_name && <><dt>设备</dt><dd>{memory.device_name}</dd></>}
              <dt>检索命中</dt><dd>{memory.hit_count} 次</dd>
            </dl>
          </details>
        </>}
      </>}
    </div>
    {!form && <div className="inspect-actions row">
      {availableActions(memory.status).map(a => {
        const Icon = tools[a]
        return <button key={a} className={cx('btn', ['forget','reject'].includes(a) && 'danger', a === 'approve' && 'primary')} onClick={() => edit(a)}><Icon/>{actions[a]}</button>
      })}
    </div>}
  </section>
}

function Batch({ selected, clear }) {
  const { refresh, toast } = useHub()
  const dialog = useRef(null)
  const [category, choose] = useState('')
  const [items, setItems] = useState([])
  const [error, fail] = useState('')
  const [busy, saving] = useState(false)
  function confirm() {
    setItems(selected.map(m => ({id:m.id, expected_rev_id:m.current_rev_id})))
    fail('')
    dialog.current.showModal()
  }
  async function submit() {
    if (busy) return
    saving(true)
    try {
      const { updated } = await api('/memory-categories','POST',{items, category})
      dialog.current?.close()
      clear()
      toast(`已更新 ${updated} 条记忆的分类`)
      await refresh()
    } catch (err) { fail(err.message) }
    finally { saving(false) }
  }
  return <div className="bulk row">
    <strong role="status">已选 {selected.length} 项</strong>
    <select aria-label="批量分类" value={category} onChange={e => choose(e.target.value)}><option value="">选择分类</option>{options(categories)}</select>
    <button className="btn primary" disabled={!category || busy} onClick={confirm}>批量改分类</button>
    <button className="btn ghost" onClick={clear}>取消选择</button>
    <dialog className="batch-confirm" aria-label="确认批量改分类" ref={dialog} onCancel={e => {if (busy) e.preventDefault()}}>
      <div className="stack">
        <h2>将 {items.length} 条记忆改为「{categories[category]}」？</h2>
        <p>仅修改分类，保留各条记忆的版本历史。任何一条校验失败，整批都不会修改。</p>
        {error && <div role="alert" className="error">{error}</div>}
        <div className="row">
          <button className="btn" disabled={busy} onClick={() => dialog.current.close()}>取消</button>
          {error && <button className="btn" disabled={busy} onClick={() => {dialog.current.close(); refresh()}}>重新载入</button>}
          <button className="btn primary" disabled={busy} onClick={submit}>{busy ? '正在保存…' : '确认修改'}</button>
        </div>
      </div>
    </dialog>
  </div>
}

function FirstRun() {
  const { open, go, syncing } = useHub()
  return <section className="first-run">
    <img src="/tape.webp" width="864" height="648" alt=""/>
    <h1>从一段会话开始</h1>
    <p>在本机整理不同工具的会话，换台电脑也能接着做。</p>
    <div className="row justify-center">
      <button className="btn primary" disabled={syncing} onClick={() => open('import')}>{syncing ? '导入中…' : '导入本机历史'}</button>
      <button className="btn" onClick={() => open('memory',{seed:{}})}><Plus/>新建记忆</button>
    </div>
    <div className="first-links">
      <button onClick={()=>go('settings',{section:'devices'})}>配对已有设备<ArrowUpRight/></button>
      <button onClick={()=>go('backups')}>设置备份计划<ArrowUpRight/></button>
    </div>
  </section>
}

function Start({ filters, clear }) {
  const { memories, sources, go } = useHub()
  const source = sources.find(s => s.source === filters.source && s.session_count)
  const filtered = Object.values(filters).some(Boolean)
  const title = source ? `${sourceLabels[source.source]} 有 ${num(source.session_count)} 个会话` : filtered ? '暂无匹配记忆' : '会话已就绪'
  return <Empty title={title} text={filtered ? '当前条件下没有记忆。' : '可以从会话原文创建记忆，或在数据来源里离线提炼。'}>
    <div className="row justify-center">
      {source && <button className="btn primary" onClick={() => go('projects',{source:source.source})}>查看此来源的会话</button>}
      {filtered && <button className="btn" onClick={clear}>清空筛选</button>}
      {!memories.length && <button className="btn" onClick={() => go('coverage')}>前往数据来源</button>}
    </div>
  </Empty>
}

function RowIcon({ memory }) {
  const Icon = kinds[memory.category] || FileText
  return <span className={'kind ' + memory.category}><Icon aria-hidden="true"/></span>
}

export function Workbench({ sourceSlot, closeMenu }) {
  const { page, params, projects, sources, memories, conflicts, go, open } = useHub()
  const home = page === 'overview'
  const saved = history.state?.board
  const [filters, setFilters] = useState(() => saved?.filters || Object.fromEntries(Object.keys(blank).map(k => [k, params[k] || ''])))
  const [checked, check] = useState(new Set())
  const [id, select] = useState(saved?.id || params.id)
  const [ascending, sort] = useState(saved?.ascending || false)
  const [more, setMore] = useState(false)
  const [view, setView] = useState(null)
  const [sessionQuery, setSessionQuery] = useState('')
  const [sessionSource, setSessionSource] = useState('')
  const extraFilters = ['category', 'status', 'scope', 'project'].filter(k => filters[k]).length
  const [inspect, show] = useState(saved?.inspect ?? Boolean(params.id))
  const list = useRef(null), backRef = useRef(null), all = useRef(null)
  const { labels, counts, rows } = useMemo(() => indexSources(memories, sources), [memories, sources])
  const names = useMemo(() => Object.fromEntries(projects.map(p => [p.id,p.name])), [projects])
  const project = m => m.project_id ? names[m.project_id] || m.project_id : '全局'
  const disputed = useMemo(() => new Set(conflicts.flatMap(c => [c.memory_a_id || c.a?.id, c.memory_b_id || c.b?.id])), [conflicts])
  const results = useMemo(() => {
    const matches = filterRows(rows, filters, names, labels, disputed)
    return matches.sort((a,b) => (ascending ? 1 : -1) * (new Date(a.updated_at) - new Date(b.updated_at)))
  }, [rows, filters, names, labels, disputed, ascending])
  const current = results.find(m => m.id === id) || results[0]
  const eligible = results.filter(editable)
  const selected = eligible.filter(m => checked.has(m.id))
  const linked = [...sourceOrder, 'manual'].filter(key => labels[key] &&
    (counts.has(key) || sources.some(s => s.source === key && s.session_count)))
  const [expanded, setExpanded] = useState(false)
  const visibleSources = [...linked].sort((a, b) => (counts.get(b) || 0) - (counts.get(a) || 0))
    .filter((key, i) => expanded || i < 5 || key === filters.source)
  const activeFilters = Object.values(filters).some(Boolean)
  const pending = useMemo(() => filterRows(rows, { ...filters, status: 'candidate' }, names, labels, disputed).length,
    [rows, filters, names, labels, disputed])
  const empty = !rows.length && !sources.some(s => s.session_count) && !activeFilters
  const hasSessions = home && sources.some(s => s.session_count > 0)
  const browsing = hasSessions && (view === 'sessions' || (!view && !rows.length && !activeFilters))
  useLayoutEffect(() => { if (list.current) list.current.scrollTop = saved?.scroll || 0 }, [empty])
  useEffect(() => {
    const node = list.current
    if (!node) return
    function remember() {
      if (!node.isConnected) return
      history.replaceState({...history.state, board:{filters, id:current?.id, ascending, inspect, scroll:node.scrollTop}}, '')
    }
    remember()
    node.addEventListener('scrollend', remember)
    return () => node.removeEventListener('scrollend', remember)
  }, [filters, current?.id, ascending, inspect, empty])
  useEffect(() => {
    if (selected.length !== checked.size) check(new Set(selected.map(m => m.id)))
    if (all.current) all.current.indeterminate = selected.length > 0 && selected.length < eligible.length
  }, [checked, results])
  function change(patch) {
    setFilters({...filters,...patch})
    show(false)
    if (list.current) list.current.scrollTop = 0
  }
  function bind(key) {
    return {value:filters[key], onChange:e => {
      const value = e.target.value
      if (key === 'project' && value) change({project:value, scope:'project'})
      else if (key === 'scope' && value === 'global') change({scope:value, project:''})
      else change({[key]:value})
    }}
  }
  function toggle(key) {
    const next = new Set(checked)
    if (next.has(key)) next.delete(key)
    else next.add(key)
    check(next)
  }
  function back() {
    show(false)
    requestAnimationFrame(() => list.current?.querySelector('[aria-current=true]')?.focus({preventScroll:true}))
  }
  function move(e, index) {
    if (e.key === ' ' && e.target.tagName === 'BUTTON') { e.preventDefault(); if (editable(results[index])) toggle(results[index].id); return }
    if (!['ArrowDown','ArrowUp','Home','End'].includes(e.key)) return
    e.preventDefault()
    const next = e.key === 'Home' ? 0 : e.key === 'End' ? results.length - 1 : index + (e.key === 'ArrowUp' ? -1 : 1)
    if (!results[next]) return
    select(results[next].id)
    list.current.querySelector(`[data-row="${next}"]`).focus()
  }
  const shortcuts = sourceSlot && createPortal(<div className="source-links">
    <div className="nav-group">{browsing ? '会话来源' : '记忆来源'}
      <button aria-label="添加来源" title="添加来源" onClick={()=>{closeMenu(); open('import')}}><Plus/></button>
    </div>
    {visibleSources.filter(key=>!browsing || sources.some(s=>s.source===key && s.session_count)).map(key => <button key={key} aria-pressed={(browsing ? sessionSource : filters.source) === key}
      title={labels[key]} onClick={() => {
        if (browsing) setSessionSource(sessionSource === key ? '' : key)
        else change({source:filters.source === key ? '' : key})
        closeMenu()
      }}>
      <SourceIcon id={key}/><span>{labels[key]}</span><small>{num(browsing ? sources.find(s=>s.source===key)?.session_count : counts.get(key))}</small>
    </button>)}
    {linked.length > 5 && <button className="expand-sources" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
      {expanded ? '收起来源' : '全部来源 · ' + linked.length}
    </button>}
    {!linked.length && <button onClick={()=>{closeMenu(); open('import')}}><FolderOpen/><span>选择来源</span></button>}
  </div>, sourceSlot)
  if (home && empty) return <>{shortcuts}<FirstRun/></>
  const filterButton = <button className="more-filters" aria-label={more ? '收起筛选' : '更多筛选'} title={more ? '收起筛选' : '更多筛选'}
    aria-expanded={more} onClick={()=>setMore(!more)}><SlidersHorizontal/>筛选{extraFilters ? ' · '+extraFilters : ''}</button>
  const title = hasSessions ? <span className="feed-switch">
    <button aria-pressed={!browsing} onClick={()=>setView('memories')}>最近记忆</button>
    <button aria-pressed={browsing} onClick={()=>{ setView('sessions'); check(new Set()); show(false) }}>最近会话</button>
  </span> : home ? '最近记忆' : '记忆库'
  return <div className={cx('workbench', home ? 'home' : 'library', !browsing && inspect && current && 'inspecting',
    !current && 'without-memory', browsing && 'browsing')}>
    {shortcuts}
    <section className="board-list">
      <div className="board-controls">
        <Heading title={title}>
          {home && browsing && <button className="btn ghost" onClick={() => go('coverage')}>提炼记忆</button>}
          <button className="btn new-memory" onClick={() => open('memory',{seed:{project_id:filters.project || null, scope:filters.scope || undefined, category:filters.category || undefined}})}><Plus/>新建记忆</button>
        </Heading>
        {!browsing && <div className={cx('filter-grid', more && 'filter-open')}>
          <label className="query"><Search/><input type="search" aria-label="搜索记忆" placeholder="搜索记忆" {...bind('q')}/></label>
          <select aria-label="来源" title={labels[filters.source] || '全部来源'} {...bind('source')}><option value="">全部来源</option>
            {options(Object.fromEntries(Object.entries(labels).filter(([id])=>linked.includes(id) || filters.source===id)))}
          </select>
          {filterButton}
          <div className="filter-options">
            <select aria-label="项目" title={names[filters.project] || '不限项目'} {...bind('project')}><option value="">不限项目</option>{options(names)}</select>
            <select aria-label="分类" {...bind('category')}><option value="">全部分类</option>{options(categories)}</select>
            <select aria-label="状态" {...bind('status')}><option value="">全部状态</option>{options(statuses)}<option value="conflict">有关联冲突</option></select>
            <select aria-label="范围" {...bind('scope')}><option value="">全部范围</option><option value="global">全局</option><option value="project">项目</option></select>
          </div>
          {activeFilters && <button className="clear-filters" title="清空条件" aria-label="清空条件" onClick={() => change(blank)}><X/></button>}
        </div>}
        {!browsing && selected.length > 0 && <Batch selected={selected} clear={() => check(new Set())}/>}
      </div>
      {browsing && <div className="mh-tools recent-sessions">
        <SessionList key={sessionSource} source={sessionSource} setSourceFilter={setSessionSource} sessionQuery={sessionQuery} setSessionQuery={setSessionQuery}/>
      </div>}
      <div className="list-head">
        <label><input type="checkbox" ref={all} aria-label="全选当前结果" title="仅可修改已确认和待审核记忆" disabled={!eligible.length} checked={!!eligible.length && selected.length === eligible.length} onChange={e => check(new Set(e.target.checked ? eligible.map(m => m.id) : []))}/></label>
        <span role="status">{num(results.length)} 条</span>
        {home && pending > 0 && <button className="review" aria-pressed={filters.status==='candidate'} onClick={() => change({status:filters.status==='candidate'?'':'candidate'})}><CheckCheck/>待审核 {pending}</button>}
        {home && !!conflicts.length && <button onClick={() => go('conflicts')}>冲突 {conflicts.length}</button>}
        <button className="sort" onClick={() => sort(!ascending)}>更新时间{ascending ? <ArrowUp/> : <ArrowDown/>}</button>
      </div>
      <div className="memory-rows" ref={list}>
        {!current && <Start filters={filters} clear={() => change(blank)}/>}
        {results.map((m,i) => <div key={m.id} onKeyDown={e => move(e,i)} className={cx('memory-row', m.id === current.id && 'current', checked.has(m.id) && 'checked')}>
          <label><RowIcon memory={m}/><input type="checkbox" disabled={!editable(m)} title={!editable(m) ? '已遗忘和已替代的记忆不能修改分类' : undefined} checked={checked.has(m.id)} aria-label={`选择 ${m.title}`} onChange={() => toggle(m.id)}/></label>
          <button data-row={i} aria-current={m.id === current.id} title={m.title} onClick={() => {
            select(m.id)
            if (matchMedia('(max-width:850px)').matches) {
              show(true)
              requestAnimationFrame(() => backRef.current?.focus())
            }
          }}>
            <span className="row-text">
              <strong>{m.title}</strong>
              {m.content && !m.content.startsWith(m.title) && <span className="row-preview">{m.content.slice(0,160)}</span>}
              <small>{disputed.has(m.id) && <em>冲突</em>}<span>{labels[sourceKey(m)]}</span>
                <span className="row-project" title={project(m)}>{project(m)}</span>
                <span>{categories[m.category]}</span>
              </small>
            </span>
            <span className="row-info"><time>{time(m.updated_at)}</time><Status value={m.status}/></span>
          </button>
        </div>)}
      </div>
    </section>
    {current && !browsing ? <Inspector key={current.id} memory={current} project={project(current)} source={labels[sourceKey(current)]} back={back} backRef={backRef}/> :
      null}
  </div>
}
