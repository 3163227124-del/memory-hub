import React, { useEffect, useMemo, useRef, useState } from 'react'
import { ArrowUpRight, Check, ChevronDown, Copy, FolderOpen, MessagesSquare, Play, SkipBack, SkipForward } from 'lucide-react'
import { api, enc, num, sourceName, time, useHub } from './shared.jsx'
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
      <span className="truncate">{candidate ? candidate.name + ' · ' + num(candidate.session_count) + ' 个会话' : total === 1 ? '项目会话' : '切换项目'}</span>
      {total > 1 && <span className="dial-count"><b>{digits(index + 1)}</b> / {digits(total)}</span>}
    </div>
    {total === 1 ? <div className="single-project">
      <strong>{num(projects[0].session_count)}</strong><span>个会话</span>
      <strong>{num(projects[0].memory_count)}</strong><span>条已确认记忆</span>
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
  const { go, open, toast, activeProjectId, setActiveProjectId } = useHub()
  const [copying, setCopying] = useState(false)
  const [copied, setCopied] = useState(null)
  const [fallback, setFallback] = useState('')
  const dialog = useRef(null)
  const index = Math.max(0, projects.findIndex(p => p.id === activeProjectId))
  const project = projects[index]
  const last = project?.latest_session
  useEffect(() => {
    if (!copied) return
    const timer = setTimeout(() => setCopied(null), 1700)
    return () => clearTimeout(timer)
  }, [copied])
  useEffect(() => {
    if (!fallback) return
    dialog.current.showModal()
    dialog.current.querySelector('textarea').select()
  }, [fallback])
  if (!project) return null

  async function copyPrompt() {
    setCopying(true)
    try {
      const {prompt} = await api('/resume/' + enc(project.id))
      try {
        await navigator.clipboard.writeText(prompt)
        setCopied(project.id)
      } catch {
        setFallback(prompt)
      }
    } catch (err) {
      toast(err.message, 'error')
    } finally {
      setCopying(false)
    }
  }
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
      {last ? <button className="deck-session" title={last.title} onClick={() => open('session',{id:last.id})}>
        <MessagesSquare size={14}/><span className="truncate">{sourceName(last.source)} · {last.title}</span><ArrowUpRight size={14}/>
      </button> : <button className="deck-session" onClick={() => go('projects',{id:project.id, tab:'memories'})}><FolderOpen size={14}/>查看项目记忆<ArrowUpRight size={14}/></button>}
      <div className="deck-actions">
        <button className="play resume-shortcut" title={'生成接续包 · ' + project.name} onClick={() => go('handoff',{id:project.id})}><Play size={13} fill="currentColor"/>接续项目</button>
        <button aria-label="复制项目接续说明" onClick={copyPrompt} disabled={copying}>
          {copied === project.id ? <><Check/>已复制</> : <><Copy/>{copying ? '生成中…' : '复制接续说明'}</>}
        </button>
      </div>
    </div>
    <ProjectDial projects={projects} index={index} choose={i => setActiveProjectId(projects[i].id)}/>
    <dialog className="batch-confirm" ref={dialog} aria-label="手动复制接续说明" onClose={() => setFallback('')}>
      <div className="stack"><h2>请选择全文复制</h2><textarea readOnly rows={10} value={fallback}/>
        <button className="btn" onClick={() => dialog.current.close()}>关闭</button>
      </div>
    </dialog>
  </section>
}
