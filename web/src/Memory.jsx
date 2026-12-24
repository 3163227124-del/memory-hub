import React, { useEffect, useMemo, useState } from 'react'
import { ArrowRight, ChevronLeft, ChevronRight, History, MessageSquare, Plus, RotateCcw, X } from 'lucide-react'
import { diffLines } from 'diff'
import { useHub, useLoad, api, time, sourceName, Empty, Loading, ErrorBox, Badge } from './shared.jsx'
import { Locations } from './Locations.jsx'

export const statuses = { active: '已生效', candidate: '待审核', superseded: '已替代', forgotten: '已遗忘' }
export const categories = { personal: '个人偏好', project: '项目决策', workflow: '已验证工作流', failure: '失败经验', task: '当前任务' }
export const actions = { move: '调整归属', category: '修改分类', create: '新建', edit: '编辑', approve: '审核通过', reject: '拒绝', supersede: '替代', revert: '回滚', forget: '遗忘', restore: '恢复', merge: '合并', sync_import: '同步导入' }
const decisions = { keep_a: '保留 A 替代 B', keep_b: '保留 B 替代 A', merge: '合并新结论', dismiss: '忽略' }
const origins = { manual: '手动录入', heuristic: '离线提炼', llm: '模型提炼', imported: '导入', demo: '示例' }
const authorLabel = author => author === 'memory-hub:auto' ? '自动记住' : author
const isAutoDecision = memory => Boolean(memory?.revisions?.some(r => r.rev_no === 1 && r.author_agent === 'memory-hub:auto'))
const pageSize = 12
const memoryPath = id => `/memories/${encodeURIComponent(id)}`
const getSource = m => m.source || m.source_session_id?.split(':')[0]
const sourceLabel = m => getSource(m) ? sourceName(getSource(m)) : origins[m.origin_flag] || '无关联会话'
const options = labels => Object.entries(labels).map(([key, label]) => <option key={key} value={key}>{label}</option>)

export function Status({ value }) {
  return <Badge tone={value === 'active' ? 'green' : value === 'candidate' ? 'amber' : 'slate'}>{statuses[value] || value}</Badge>
}

export function Evidence({ memory, original = false, drawer = false }) {
  const { open, version } = useHub()
  const { id } = memory
  const { data, error, retry, loading } = useLoad(`${memoryPath(id)}/source`, version)
  const { session, message, excerpt } = data || {}
  const quote = original && message ? message.content : excerpt || message?.content || memory.source_excerpt
  const manual = memory.origin_flag === 'manual' && !memory.source_session_id && !quote
  return <>
    <section className="evidence stack">
      <div className="between"><strong>{original ? '原始内容' : '来源摘录'}</strong>{message?.timestamp && <time>{time(message.timestamp)}</time>}</div>
      {loading ? <Loading/> : error ? <ErrorBox error={error} retry={retry}/> : <>
        {session && <div className="small muted">{sourceName(session.source)} · {session.title}</div>}
        {quote && <blockquote className="whitespace-pre-wrap">{quote}</blockquote>}
        {session ? <button className="btn self-start" onClick={() => open('session', { id: session.id, messageId: message?.id })}>
          <MessageSquare/>{drawer ? '查看原始会话' : message ? '定位原始消息' : '打开会话'}
        </button> : <p className="muted">{quote ? '仅有摘录，本机没有原会话' : manual ? '手动创建' : '本机无关联会话'}</p>}
      </>}
    </section>
    <Locations memoryId={id}/>
  </>
}

function Source({ memory }) {
  const { open } = useHub()
  const { source_session_id: id, source_message_id: messageId, source_excerpt: excerpt } = memory
  if (!id && !excerpt) return null
  return <section className="card pad stack min-w-0">
    <div className="between">
      <strong>来源 · {sourceLabel(memory)}</strong>
      {id && <button type="button" className="btn" onClick={() => open('session', { id, messageId })}><MessageSquare size={15}/>查看原始会话</button>}
    </div>
    {excerpt && <blockquote className="small muted whitespace-pre-wrap">{excerpt}</blockquote>}
  </section>
}

export function MemoryList({ projectId, initialStatus = '', practice = false, showCreate = true }) {
  return <List key={JSON.stringify([projectId, initialStatus, practice, showCreate])} {...{ projectId, initialStatus, practice, showCreate }}/>
}

function List({ projectId, initialStatus, practice, showCreate }) {
  const { memories, projects, sources, open } = useHub()
  const [filters, setFilters] = useState({ status: initialStatus, category: '', scope: '', source: '', q: '', project: '' })
  const [page, setPage] = useState(1)
  const project = projectId || filters.project
  const names = new Map(projects.map(p => [p.id, p.name]))
  const harnesses = new Set([...sources.map(s => s.source), ...memories.map(getSource)].filter(Boolean))
  const choices = practice ? { workflow: categories.workflow, failure: categories.failure } : categories
  const q = filters.q.trim().toLowerCase()
  const results = memories.filter(m => (!project || project === m.project_id)
    && (!practice || m.category in choices)
    && (!filters.scope || m.scope === filters.scope)
    && (!filters.category || m.category === filters.category)
    && (!filters.status || m.status === filters.status)
    && (!filters.source || getSource(m) === filters.source)
    && (!q || [m.title, m.content, m.topic_key].some(s => s?.toLowerCase().includes(q))))
  const pages = Math.max(1, Math.ceil(results.length / pageSize))
  const current = Math.min(page, pages)
  function bind(key) {
    return { value: filters[key], onChange: e => {
      const value = e.target.value
      const next = { ...filters, [key]: value }
      if (key === 'scope' && value === 'global') next.project = ''
      if (key === 'project' && value) next.scope = 'project'
      setFilters(next)
      setPage(1)
    } }
  }
  function create() {
    open('memory', { seed: { project_id: project || null, category: filters.category || (practice ? 'workflow' : undefined), scope: filters.scope || undefined } })
  }
  return <div className="stack min-w-0 [overflow-wrap:anywhere]">
    <section className="card pad stack">
      <div className="between">
        <strong>共 {results.length} 条记忆</strong>
        {showCreate && <button className="btn primary" onClick={create}><Plus size={16}/>新建记忆</button>}
      </div>
      <div className="grid gap-2 [grid-template-columns:repeat(auto-fit,minmax(min(100%,9rem),1fr))] [&>*]:min-w-0 [&>*]:w-full">
        <input type="search" aria-label="搜索记忆" placeholder="搜索标题、正文、主题" {...bind('q')}/>
        {!projectId && <>
          <select aria-label="范围" {...bind('scope')}><option value="">全部范围</option><option value="global">全局</option><option value="project">项目</option></select>
          <select aria-label="项目" {...bind('project')}><option value="">不限项目</option>{options(Object.fromEntries(names))}</select>
        </>}
        <select aria-label="分类" {...bind('category')}><option value="">全部分类</option>{options(choices)}</select>
        <select aria-label="状态" {...bind('status')}><option value="">全部状态</option>{options(statuses)}</select>
        <select aria-label="来源" {...bind('source')}><option value="">全部来源</option>{[...harnesses].map(s => <option key={s} value={s}>{sourceName(s)}</option>)}</select>
      </div>
    </section>
    {!results.length ? <Empty title="暂无匹配记忆" text="调整筛选条件，或直接添加一条记忆。"/> : <section className="card divide-y divide-[var(--line)]">
      {results.slice((current - 1) * pageSize, current * pageSize).map(m => <button key={m.id} type="button" className="block w-full min-w-0 cursor-pointer p-4 text-left hover:bg-[var(--soft)] focus-visible:outline-inset" onClick={() => open('memory', { id: m.id })}>
        <span className="between"><strong className="min-w-0 flex-1">{m.title}</strong><Status value={m.status}/></span>
        <span className="my-2 line-clamp-2 text-sm muted">{m.content}</span>
        <span className="row small muted">
          <Badge tone={m.category === 'workflow' ? 'green' : m.category === 'failure' ? 'rose' : 'blue'}>{categories[m.category]}</Badge>
          <span>{m.project_id ? names.get(m.project_id) || m.project_id : '全局'}</span>
          <span>{sourceLabel(m)}</span><span>v{m.rev_count}</span><span>{time(m.updated_at)}</span>
        </span>
      </button>)}
    </section>}
    {pages > 1 && <nav className="row justify-center" aria-label="记忆分页">
      <button className="btn" disabled={current === 1} onClick={() => setPage(current - 1)}><ChevronLeft size={16}/>上一页</button>
      <span className="small muted">{current} / {pages}</span>
      <button className="btn" disabled={current === pages} onClick={() => setPage(current + 1)}>下一页<ChevronRight size={16}/></button>
    </nav>}
  </div>
}

function Diff({ before, after }) {
  const changes = useMemo(() => diffLines(before, after, { timeout: 500 }) || [
    { removed: true, value: before }, { added: true, value: after }
  ], [before, after])
  return <div className="overflow-hidden rounded-lg border border-[var(--line)] font-mono text-sm">
    {changes.map((part, i) => <div key={i} className="flex gap-2 px-2 py-1" style={part.added || part.removed ? {
      color: part.added ? 'var(--green)' : 'var(--rose)', background: 'color-mix(in srgb, currentColor 9%, transparent)'
    } : undefined}>
      <span className="shrink-0 select-none">{part.added ? '新增 +' : part.removed ? '删除 −' : ''}</span>
      <span className="min-w-0 whitespace-pre-wrap">{part.value}</span>
    </div>)}
  </div>
}

export function Revisions({ memory, onRevert }) {
  const revisions = [...memory.revisions].sort((a, b) => b.rev_no - a.rev_no)
  const [from, setFrom] = useState((revisions[1] || revisions[0])?.id)
  const [to, setTo] = useState(revisions[0]?.id)
  if (!revisions.length) return <Empty title="暂无版本记录" text="此记忆尚无可对比的版本。"/>
  const left = revisions.find(r => r.id === from)
  const right = revisions.find(r => r.id === to)
  const selector = (label, rev, select) => <label className="field min-w-0 flex-1">{label}
    <select className="min-w-0 w-full" value={rev.id} onChange={e => {
      const next = e.target.value
      if (rev === left && next === to) setTo(from)
      if (rev === right && next === from) setFrom(to)
      select(next)
    }}>
      {revisions.map(r => <option key={r.id} value={r.id}>v{r.rev_no} · {actions[r.action] || r.action} · {time(r.created_at)}</option>)}
    </select>
    <span>{[rev.title, categories[rev.metadata?.category], statuses[rev.status]].filter(Boolean).join(' · ')}</span>
  </label>
  return <div className="stack">
    {revisions.length > 1 && <>
    <div className="revision-select flex min-w-0 items-start gap-2">
      {selector('原版本', left, setFrom)}<ArrowRight className="mt-8 shrink-0" size={16}/>{selector('对比版本', right, setTo)}
    </div>
    {left.title !== right.title && <Diff before={left.title} after={right.title}/>}
    {left.content === right.content ? <p className="small muted">两个版本的正文相同</p> : <Diff before={left.content} after={right.content}/>}
    </>}
    <h3 className="row"><History size={16}/>版本历史 · {revisions.length}</h3>
    {revisions.map(r => <article className="card pad stack" key={r.id}>
      <div className="between">
        <strong>v{r.rev_no} · {actions[r.action] || r.action}</strong><Status value={r.status}/>
        {r.id === memory.current_rev_id ? <Badge tone="blue">当前版本</Badge> : <button className="btn" onClick={() => onRevert(r)}><RotateCcw size={14}/>回滚至 v{r.rev_no}</button>}
      </div>
      <div className="small muted">{[time(r.created_at), authorLabel(r.author_agent), r.device_name].filter(Boolean).join(' · ')}</div>
      <div>{[categories[r.metadata?.category], r.reason?.replace(/\n\[project-move:.*\]$/,'')].filter(Boolean).join(' · ')}</div>
      <details><summary className="cursor-pointer">{r.title}</summary><div className="mt-2 whitespace-pre-wrap">{r.content}</div></details>
    </article>)}
  </div>
}

function TextFields({ initial, titleLabel = '标题', contentLabel = '正文' }) {
  return <>
    <label className="field">{titleLabel}<input name="title" required defaultValue={initial.title}/></label>
    <label className="field">{contentLabel}<textarea name="content" rows={7} required defaultValue={initial.content}/></label>
  </>
}

function Confirmation({ label, busy, cancel, danger }) {
  return <>
    <label className="field">变更原因<input name="reason" required placeholder="简述原因，保留在变更记录中"/></label>
    <div className="row">
      <button type="submit" className={`btn ${danger ? 'danger' : 'primary'}`} disabled={busy}>{busy ? '正在保存…' : label}</button>
      <button type="button" className="btn" disabled={busy} onClick={cancel}>取消</button>
    </div>
  </>
}

function readForm(form) {
  return Object.fromEntries([...new FormData(form)].map(([name, value]) => [name, value.trim()]))
}

export function MemoryForm({ memory, action, revision, cancel, saved }) {
  const { projects, memories, toast } = useHub()
  const [busy, setBusy] = useState(false)
  const [replacement, setReplacement] = useState('')
  const creating = action === 'create'
  const editing = creating || action === 'edit'
  const replacing = action === 'supersede'
  const [project, setProject] = useState(memory.project_id || (memory.scope === 'project' ? projects[0]?.id : '') || '')
  async function submit(event) {
    event.preventDefault()
    if (busy) return
    const body = readForm(event.currentTarget)
    if (!body.reason || ((editing || (replacing && !replacement)) && (!body.title || !body.content))) return toast('请填写完整内容和变更原因', 'error')
    if (replacement) body.replacement_id = replacement
    if (creating) {
      body.project_id = project || null
      body.scope = project ? 'project' : 'global'
      for (const key of ['source_session_id', 'source_message_id', 'source_excerpt', 'agent_tag']) {
        if (memory[key] != null) body[key] = memory[key]
      }
    } else {
      body.action = action
      body.expected_rev_id = memory.current_rev_id
      if (revision) body.rev_id = revision.id
    }
    setBusy(true)
    try {
      const result = await api(creating ? '/memories' : memoryPath(memory.id), 'POST', body)
      toast(`${actions[action]}成功`)
      saved(result)
    } catch (error) {
      toast(error.message, 'error')
      setBusy(false)
    }
  }
  return <form onSubmit={submit} className="stack min-w-0">
    {!creating && <strong>{actions[action]} · {memory.title}</strong>}
    {editing && <>
      <label className="field">所属项目<select disabled={!creating} className="w-full min-w-0" value={project} onChange={e => setProject(e.target.value)}>
        <option value="">全局</option>{projects.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
      </select></label>
      <div className="grid gap-3 sm:grid-cols-2">
        <label className="field">分类<select name="category" defaultValue={memory.category || (project ? 'project' : 'personal')}>{options(categories)}</select></label>
        <label className="field">主题键<input name="topic_key" placeholder="例如 image.output_resolution" defaultValue={memory.topic_key}/></label>
      </div>
      {creating && <label className="field">初始状态<select name="status" defaultValue={memory.status || 'active'}>{options({ active: statuses.active, candidate: statuses.candidate })}</select></label>}
    </>}
    {replacing && <>
      <p className="small muted">旧记忆将标记为已替代并保留历史。</p>
      <label className="field">替代方案<select className="min-w-0 w-full" value={replacement} onChange={e => setReplacement(e.target.value)}>
        <option value="">创建新记忆</option>
        {memories.filter(m => m.status === 'active' && m.id !== memory.id && m.project_id === memory.project_id).map(m => <option key={m.id} value={m.id}>{m.title} · {m.content.slice(0, 40)}</option>)}
      </select></label>
      {replacement && <div className="whitespace-pre-wrap">{memories.find(m => m.id === replacement)?.content}</div>}
    </>}
    {(editing || (replacing && !replacement)) && <TextFields initial={memory}/>}
    {creating && <Source memory={memory}/>}
    {revision && <section className="card pad stack">
      <strong>回滚至 v{revision.rev_no} · {revision.title}</strong>
      <div className="whitespace-pre-wrap">{revision.content}</div>
      <p className="small muted">将恢复为{statuses[revision.status]}{revision.metadata?.category && ' · '+categories[revision.metadata.category]}，追加新版本并保留全部历史。</p>
    </section>}
    {!editing && !replacing && !revision && <div className="whitespace-pre-wrap">{memory.content}</div>}
    <Confirmation label={editing ? (creating ? '创建记忆' : '保存修改') : `确认${actions[action]}`} busy={busy} cancel={cancel} danger={['reject', 'forget'].includes(action)}/>
  </form>
}

export function availableActions(status) {
  return status === 'candidate' ? ['approve', 'reject', 'edit', 'forget']
    : status === 'active' ? ['edit', 'supersede', 'forget'] : status === 'forgotten' ? ['restore'] : ['forget']
}

export function MemoryDrawer({ id, seed, initialAction = '' }) {
  return <Drawer key={(id || 'new') + ':' + initialAction} id={id} seed={seed || {}} initialAction={initialAction}/>
}

function Drawer({ id: initialId, seed, initialAction = '' }) {
  const [id, setId] = useState(initialId)
  const { projects, open, close, refresh, toast } = useHub()
  const [memory, setMemory] = useState(null)
  const [error, setError] = useState(null)
  const [reload, setReload] = useState(0)
  const [history, setHistory] = useState(false)
  const [action, setAction] = useState(id ? initialAction : 'create')
  const [revision, setRevision] = useState(null)
  useEffect(() => {
    if (!id) return
    let active = true
    api(memoryPath(id)).then(data => { if (active) setMemory(data) })
      .catch(err => { if (active) setError(err) })
    return () => { active = false }
  }, [id, reload])
  function retry() {
    setError(null)
    setMemory(null)
    setReload(n => n + 1)
  }
  function cancel() {
    if (!id) return close()
    setRevision(null)
    setAction('')
  }
  function saved(result) {
    Promise.resolve(refresh()).catch(err => toast(err.message, 'error'))
    if (!id) {
      if (!result?.id) return close()
      setAction('')
      setId(result.id)
      return
    }
    cancel()
    setHistory(action === 'revert')
    retry()
  }
  const status = memory?.status
  const available = availableActions(status)
  return <>
    <div className="drawer-head">
      <h2 className="title min-w-0">{!id ? '新建记忆' : action ? `${actions[action]}记忆` : '记忆详情'}</h2>
      <button className="icon-btn" aria-label="关闭" onClick={close}><X size={19}/></button>
    </div>
    <div className="drawer-body stack min-w-0 [overflow-wrap:anywhere] [&_.field]:min-w-0 [&_input]:min-w-0 [&_textarea]:min-w-0 [&_select]:min-w-0 [&_input]:max-w-full [&_textarea]:max-w-full [&_select]:max-w-full" key={action || (history ? 'history' : 'detail')}>
      {error ? <ErrorBox error={error} retry={retry}/> : id && !memory ? <Loading/> : action ?
        <MemoryForm memory={memory || seed} {...{ action, revision, cancel, saved }}/> : <>
          <div className="row"><Status value={status}/>{isAutoDecision(memory) && <Badge tone="blue">自动记住</Badge>}<Badge tone="blue">{categories[memory.category]}</Badge><span className="small muted">v{memory.rev_count}</span></div>
          <h3 className="title">{memory.title}</h3>
          <div className="tabs"><button className={!history ? 'active' : ''} onClick={() => setHistory(false)}>详情</button><button className={history ? 'active' : ''} onClick={() => setHistory(true)}>历史与 Diff</button></div>
          {history ? <Revisions memory={memory} onRevert={r => { setRevision(r); setAction('revert') }}/> : <>
            <div className="row">{available.map(a => <button key={a} className={`btn ${a === available[0] && a !== 'forget' ? 'primary' : ['forget', 'reject'].includes(a) ? 'danger' : ''}`} onClick={() => setAction(a)}>{actions[a]}</button>)}</div>
            {memory.superseded_by_id && <button className="btn self-start" onClick={() => open('memory', { id: memory.superseded_by_id })}>查看替代记忆<ArrowRight size={15}/></button>}
            <div className="card pad whitespace-pre-wrap leading-relaxed">{memory.content}</div>
            <div className="small muted grid gap-2">
              <div>范围 · {memory.project_id ? projects.find(p => p.id === memory.project_id)?.name || memory.project_id : '全局'}</div>
              <div>主题 · {memory.topic_key}</div>
              <div>{[origins[memory.origin_flag], memory.device_name, memory.agent_tag].filter(Boolean).join(' · ')}</div>
              <div>更新于 {time(memory.updated_at)} · 命中 {memory.hit_count} 次</div>
            </div>
            <Evidence memory={memory} drawer/>
          </>}
        </>}
    </div>
  </>
}

function ConflictSide({ side, memory }) {
  const { open } = useHub()
  return <section className="stack min-w-0 rounded-xl bg-[var(--soft)] p-4">
    <div className="between"><Badge tone="blue">记忆 {side}</Badge>{memory && <Status value={memory.status}/>}</div>
    {memory ? <>
      <strong>{memory.title}</strong>
      <div className="whitespace-pre-wrap text-sm leading-relaxed">{memory.content}</div>
      <span className="small muted">{sourceLabel(memory)} · {time(memory.updated_at)}</span>
      <button className="btn self-start" onClick={() => open('memory', { id: memory.id })}>查看详情<ArrowRight size={14}/></button>
    </> : <span className="muted">未找到关联记忆</span>}
  </section>
}

function Conflict({ conflict, a, b, project }) {
  const { refresh, toast } = useHub()
  const [action, setAction] = useState('')
  const [busy, setBusy] = useState(false)
  async function resolve(event) {
    event.preventDefault()
    if (busy) return
    const body = readForm(event.currentTarget)
    if (!body.reason || (action === 'merge' && (!body.title || !body.content))) return toast('请完整填写裁决信息', 'error')
    setBusy(true)
    try {
      await api(`/conflicts/${encodeURIComponent(conflict.id)}`, 'POST', { ...body, action })
      toast(`已处理冲突 · ${decisions[action]}`)
      setAction('')
      await refresh()
    } catch (error) {
      toast(error.message, 'error')
    } finally {
      setBusy(false)
    }
  }
  return <article className="card pad stack min-w-0">
    <div className="between"><strong>{conflict.topic_key || project}</strong><Badge tone={conflict.severity === 'high' ? 'rose' : 'amber'}>{conflict.severity === 'high' ? '高风险' : '中风险'}</Badge></div>
    <div className="small muted">{project} · {time(conflict.created_at)}</div>
    <p>{conflict.reason}</p>
    <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
      <ConflictSide side="A" memory={a}/><ConflictSide side="B" memory={b}/>
    </div>
    {!action ? <div className="row">{Object.entries(decisions).map(([key, label]) => <button key={key} className={`btn ${key === 'dismiss' ? 'ghost' : ''}`} disabled={busy || ((!a || !b) && key !== 'dismiss')} onClick={() => setAction(key)}>{label}</button>)}</div> :
      <form className="stack" onSubmit={resolve}>
        <strong>{decisions[action]}</strong>
        {action === 'merge' && <TextFields initial={{ title: a.title, content: `${a.content}\n\n${b.content}` }} titleLabel="新标题" contentLabel="合并后的结论"/>}
        <Confirmation label="确认裁决" busy={busy} cancel={() => setAction('')}/>
      </form>}
  </article>
}

export function Conflicts() {
  const { conflicts, memories, projects, go } = useHub()
  const byId = new Map(memories.map(m => [m.id, m]))
  const names = new Map(projects.map(p => [p.id, p.name]))
  if (!conflicts.length) return <Empty title="暂无待处理冲突" text="同一主题出现矛盾结论时，可在这里对比和裁决。"><button className="btn" onClick={() => go('memories',{status:'candidate'})}>查看待审核记忆</button></Empty>
  return <div className="stack min-w-0 [overflow-wrap:anywhere]">
    <strong>待处理冲突 · {conflicts.length}</strong>
    {conflicts.map(c => <Conflict key={c.id} conflict={c} a={c.a || byId.get(c.memory_a_id)} b={c.b || byId.get(c.memory_b_id)} project={c.project_id ? names.get(c.project_id) || c.project_id : '全局'}/>)}
  </div>
}
