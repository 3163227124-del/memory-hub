import React, { useMemo, useState } from 'react'
import { ArrowUpRight, ChevronDown, Eye, FolderOpen, MessagesSquare, Plug, SkipBack, SkipForward } from 'lucide-react'
import { num, sourceName, time, useHub } from './shared.jsx'
import { summarizeAgents, useAgents, useCollection } from './Continuity.jsx'
import './deck.css'

export function recentProjects(projects, memories) {
  const lastMemory = new Map()
  for (const memory of memories) {
    if (memory.project_id && ['candidate', 'active'].includes(memory.status)) {
      const previous = lastMemory.get(memory.project_id) || ''
      if (memory.updated_at > previous) lastMemory.set(memory.project_id, memory.updated_at)
    }
  }
  return projects.filter(p => p.id !== 'inbox' && (p.session_count || p.memory_count || lastMemory.has(p.id)))
    .map(p => {
      const activity = [lastMemory.get(p.id), p.latest_session?.updated_at].filter(Boolean).sort().at(-1)
      return { ...p, activity: activity || p.updated_at }
    })
    .sort((a,b) => Date.parse(b.activity) - Date.parse(a.activity))
}

function ProjectDial({ projects, index, choose }) {
  const total = projects.length
  const steps = Math.min(72, total)
  const [hover, setHover] = useState(null)
  const candidate = projects[hover]
  // Adjacent projects share a slot only when there are more projects than ticks.
  const levels = useMemo(() => {
    const values = Array(steps).fill(0)
    projects.forEach((p, i) => {
      const slot = Math.round(i * (steps - 1) / Math.max(total - 1, 1))
      values[slot] += p.session_count
    })
    const peak = Math.max(1, ...values)
    return values.map(value => Math.sqrt(value / peak))
  }, [projects, steps, total])
  const position = total === 1 ? 0.5 : index / (total - 1)
  const digits = i => String(i).padStart(2,'0')
  return <div className="project-dial" role="group" aria-label="按最近活动切换项目">
    <div className="dial-header">
      <span className="truncate">{candidate ? candidate.name + ' · ' + num(candidate.session_count) + ' 个会话' : total === 1 ? '项目会话' : '拖动刻度切换项目'}</span>
      {total > 1 && <span className="dial-count"><b>{digits(index + 1)}</b> / {digits(total)}</span>}
    </div>
    {total === 1 ? <div className="single-project">
      <strong>{num(projects[0].session_count)}</strong><span>个会话</span>
      <strong>{num(projects[0].memory_count)}</strong><span>条已生效记忆</span>
    </div> : <div className="dial-controls">
      <button type="button" aria-label="上一个项目" title="上一个项目" disabled={!index} onClick={() => choose(index - 1)}><SkipBack/></button>
      <div className="dial-scale">
        <div className="dial-bars" aria-hidden="true" data-sparse={steps < 16}>
          {levels.map((level, i) => <i key={i} className={i === Math.round(position * (steps - 1)) ? 'here' : ''} style={{height: (14 + 86 * level) + '%'}}/>)}
          {candidate && <b className="ghost-head" style={{left: (hover / (total - 1) * 100) + '%'}}/>}
          <b style={{left: (position * 100) + '%'}}/>
        </div>
        <input type="range" min="0" max={total - 1} value={index} disabled={total < 2}
          aria-label="项目刻度" aria-valuetext={projects[index].name} title="拖动切换项目，柱高表示会话数"
          onPointerMove={event => {
            const rect = event.currentTarget.getBoundingClientRect()
            const fraction = (event.clientX - rect.left - 6) / Math.max(1, rect.width - 12)
            setHover(Math.round(Math.min(1, Math.max(0, fraction)) * (total - 1)))
          }}
          onPointerLeave={()=>setHover(null)}
          onChange={event => choose(Number(event.target.value))}/>
      </div>
      <button type="button" aria-label="下一个项目" title="下一个项目" disabled={index === total - 1} onClick={() => choose(index + 1)}><SkipForward/></button>
    </div>}
  </div>
}

export function ProjectDeck({ projects }) {
  const { go, open, memories = [], conflicts = [], activeProjectId, setActiveProjectId } = useHub()
  const agents = useAgents()
  const collection = useCollection()
  const index = Math.max(0, projects.findIndex(p => p.id === activeProjectId))
  const project = projects[index]
  const last = project?.latest_session
  const summary = summarizeAgents(agents)
  const autoRememberActive = collection.data?.enabled && collection.data?.autoRemember === true
  const disputed = useMemo(() => new Set(
    conflicts
      .filter(c => !c.status || c.status === 'open')
      .flatMap(c => [c.memory_a_id || c.a?.id, c.memory_b_id || c.b?.id])
      .filter(Boolean)
  ), [conflicts])
  const latest = useMemo(() => {
    if (!project) return null
    const active = memories
      .filter(m => m.project_id === project.id && m.status === 'active' && !m.superseded_by_id && !disputed.has(m.id))
      .sort((a, b) => Date.parse(b.updated_at) - Date.parse(a.updated_at))
    const decision = active.find(m => m.category === 'project')
    if (decision) return { item: decision, label: '最新决定' }
    if (active[0]) return { item: active[0], label: '最新记忆' }
    return null
  }, [project, memories, disputed])
  if (!project) return null
  return <section className="project-deck" aria-label="最近项目">
    <button className="tape" title="打开项目" aria-label={'打开项目 ' + project.name}
      onClick={() => go('projects',{id:project.id})}>
      <img key={project.id} width="864" height="648" src="/tape.webp" alt="" draggable="false"/>
    </button>
    <div className="deck-info">
      <div className="deck-meta">
        <span>最近项目</span><time>{time(project.activity)}</time>
        {projects.length > 1 && <span className="deck-sessions">{num(project.session_count)} 个会话</span>}
      </div>
      <div className="deck-picker" title={project.name}>
        <strong className="truncate">{project.name}</strong>
        <ChevronDown size={18}/>
        <select aria-label="切换最近项目" value={project.id} onChange={e => setActiveProjectId(e.target.value)}>
          {projects.map(p => <option key={p.id} value={p.id}>{p.name} · {num(p.session_count)} 会话</option>)}
        </select>
      </div>
      {latest ? <div className="deck-decision" aria-label="项目最新决定">
        <span className="deck-decision-label">{latest.label}</span>
        <button type="button" className="deck-decision-title truncate" title={latest.item.title}
          onClick={() => open('memory', { id: latest.item.id })}>{latest.item.title}</button>
        <button type="button" className="deck-decision-act" aria-label={'纠错 ' + latest.item.title}
          onClick={() => open('memory', { id: latest.item.id, initialAction: 'edit' })}>纠错</button>
        <button type="button" className="deck-decision-act danger" aria-label={'遗忘 ' + latest.item.title}
          onClick={() => open('memory', { id: latest.item.id, initialAction: 'forget' })}>遗忘</button>
      </div> : last ? <button className="deck-session" title={'查看最近会话 · ' + last.title} onClick={() => open('session',{id:last.id})}>
        <MessagesSquare size={14}/><span className="truncate">{sourceName(last.source)} · {last.title}</span><ArrowUpRight size={14}/>
      </button> : <button className="deck-session" onClick={() => go('projects',{id:project.id, tab:'memories'})}><FolderOpen size={14}/>查看项目记忆<ArrowUpRight size={14}/></button>}
      <div className="deck-actions">
        <button className="agent-access" onClick={() => go('settings',{section:'agents',project:project.id})}>
          <Plug/>{summary.configured > 0 ? '管理 Agent' : '接入 Agent'}
        </button>
        <button className="resume-shortcut" title={'预览接续说明 · ' + project.name} onClick={() => go('handoff',{id:project.id,view:'prompt'})}><Eye/>预览与导出</button>
      </div>
      {summary.label && <button type="button" className="deck-status" data-tone={summary.tone}
        title={summary.label + ' · 点击查看 Agent 配置'} onClick={() => go('settings', { section: 'agents', project: project.id })}>
        <i aria-hidden="true"/>
        <span className="truncate">{summary.label}{autoRememberActive && <span className="deck-mode"> · 已开启自动记忆</span>}</span>
      </button>}
    </div>
    <ProjectDial projects={projects} index={index} choose={i => setActiveProjectId(projects[i].id)}/>
  </section>
}
