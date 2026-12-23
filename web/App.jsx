import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  Check, ChevronRight, CircleAlert, Settings2, Database, Library, ArchiveRestore,
  Folder, Play, PanelsTopLeft, Menu, Moon, PanelLeftClose,
  PanelLeftOpen, CassetteTape, RefreshCw, Search, Sun, X,
} from 'lucide-react'
import { ImportDialog } from './src/Sources.jsx'
import { WindowControls } from './src/WindowControls.jsx'
import { Hub, api, Heading, Loading, ErrorBox, cx, useHub } from './src/shared.jsx'
import { Coverage } from './src/Dashboard.jsx'
import { Projects, ProjectEditor, SessionDrawer, Handoff } from './src/Projects.jsx'
import { Backups, BackupStatus } from './src/Backups.jsx'
import { ProjectDeck, recentProjects } from './src/ProjectDeck.jsx'
import { Workbench } from './src/Workbench.jsx'
import { MemoryDrawer, Conflicts } from './src/Memory.jsx'
import { SearchDialog, Settings } from './src/Connections.jsx'
import { SyncProvider, SyncStatus } from './src/Continuity.jsx'

const pages = {
  overview: ['工作台', PanelsTopLeft], projects: ['项目', Folder],
  memories: ['记忆库', Library], conflicts: ['冲突中心', CircleAlert],
  handoff: ['接续中心', CassetteTape], coverage: ['数据来源', Database],
  backups: ['备份与恢复', ArchiveRestore], settings: ['连接设置', Settings2],
}
function route() {
  const [key, query] = location.hash.slice(1).split('?')
  return {page: Object.hasOwn(pages, key) ? key : 'overview', params: Object.fromEntries(new URLSearchParams(query))}
}
function Overlay({layer}) {
  const {close} = useHub()
  const dialog = useRef()
  const {kind, props} = layer
  const Panel = {import: ImportDialog, search: SearchDialog, memory: MemoryDrawer, session: SessionDrawer, project: ProjectEditor}[kind]
  useEffect(() => {
    const node = dialog.current
    node.showModal()
    node.querySelector('[data-focus]')?.focus()
    return () => node.close()
  }, [])
  return <dialog ref={dialog} aria-label={{import:'导入本机历史',search:'全局搜索',memory:'记忆详情',session:'历史会话',project:'项目设置'}[kind]}
    className={cx('overlay',['import','search'].includes(kind) ? 'palette' : 'drawer')}
    onCancel={e => {e.preventDefault(); close()}}
    onClick={e => { if (e.target === e.currentTarget) close() }}>
    <div className="overlay-inner"><Panel {...props}/></div>
    <Notice/>
  </dialog>
}
function Notice() {
  const {notice} = useHub()
  if (!notice) return null
  const Icon = notice.type === 'error' ? CircleAlert : Check
  return <div role="status" className={cx('toast',notice.type === 'error' && 'bad')}><Icon size={17}/>{notice.text}</div>
}
function Workspace() {
  const {page,params,go,projects,activeProjectId,open,conflicts,memories,stats,loading,error,refresh,syncing} = useHub()
  const [collapsed,collapse] = useState(localStorage.getItem('mh-nav') === 'small')
  const [menu,setMenu] = useState(false)
  const [theme,setTheme] = useState(() => localStorage.getItem('mh-theme') || (matchMedia('(prefers-color-scheme:dark)').matches ? 'dark' : 'light'))
  const dark = theme === 'dark'
  const board = page === 'overview' || page === 'memories'
  const [sourceSlot,setSourceSlot] = useState(null)
  const menuButton = useRef(null)
  useEffect(() => {document.documentElement.dataset.theme = theme; localStorage.setItem('mh-theme',theme)},[theme])
  useEffect(() => {localStorage.setItem('mh-nav',collapsed?'small':'full')},[collapsed])
  useEffect(() => {document.title = pages[page][0] + ' · Memory Hub'; setMenu(false)},[page,params])
  useEffect(() => {
    if (!menu) return
    document.querySelector('.sidebar .mobile-only')?.focus()
    const media = matchMedia('(max-width:1050px)')
    const resize = () => {if (!media.matches) setMenu(false)}
    media.addEventListener('change',resize)
    const escape = e => {if (e.key === 'Escape' && !document.querySelector('dialog[open]')) setMenu(false)}
    window.addEventListener('keydown',escape)
    return () => {media.removeEventListener('change',resize); window.removeEventListener('keydown',escape); menuButton.current?.focus()}
  },[menu])
  const tracks = useMemo(() => recentProjects(projects, memories), [projects, memories])
  const recent = tracks.slice(0, 4)
  const pending = memories.filter(m=>m.status==='candidate').length
  const shortcutProject = (params.id && projects.find(p=>p.id===params.id))
    || (activeProjectId && projects.find(p=>p.id===activeProjectId))
    || tracks[0] || null
  const shortcutLabel = shortcutProject
    ? `生成接续包 · ${shortcutProject.id==='inbox'?'未归类':shortcutProject.name}`
    : '生成接续包'
  const search = <button className="global-search" title="全局搜索" aria-label="全局搜索" onClick={()=>{setMenu(false);open('search')}}>
    <Search/><span>全局搜索</span><kbd>{navigator.platform.includes('Mac')?'⌘':'Ctrl'} K</kbd>
  </button>
  const group = ['coverage','backups','settings'].includes(page) ? '资料管理' : '工作区'

  return <div className={cx('shell',collapsed && 'compact',menu && 'menu-open')}>
    {menu && <button aria-label="关闭导航" className="scrim" onClick={()=>setMenu(false)}/>}
    <aside className="sidebar">
      <div className="logo">
        <a href="#overview" aria-label="Memory Hub 首页" title="Memory Hub" onClick={()=>setMenu(false)}>
          <span className="brand-mark" aria-hidden="true"/><strong>Memory Hub</strong>
        </a>
        <button type="button" className="icon-btn rail-toggle" title={collapsed?'展开导航':'折叠导航'} aria-expanded={!collapsed} aria-label={collapsed?'展开导航':'折叠导航'} onClick={()=>collapse(!collapsed)}>{collapsed?<PanelLeftOpen/>:<PanelLeftClose/>}</button>
        <button className="icon-btn mobile-only" aria-label="关闭菜单" onClick={()=>setMenu(false)}><X/></button>
      </div>
      <nav aria-label="工作台">
        {Object.entries(pages).map(([key,[text,Icon]],i)=><React.Fragment key={key}>
          {i===5 && <>
            {board && <div className="source-slot" ref={setSourceSlot}/>}
            {!board && !!recent.length && <div className="recent">
              <div className="nav-group">最近项目</div>
              {recent.map(p => <button key={p.id} title={p.name} onClick={()=>go('projects',{id:p.id})}>
                <Folder/><span className="truncate">{p.name}</span>
              </button>)}
            </div>}
            <div className="nav-group">管理</div>
          </>}
          <a href={'#'+key} title={text} aria-label={text} aria-current={page===key?'page':undefined} onClick={()=>setMenu(false)}><Icon/><span>{text}</span>
            {key==='conflicts' && conflicts.length>0 && <b>{conflicts.length}</b>}
            {key==='memories' && pending>0 && <b className="count">{pending}</b>}
          </a>
        </React.Fragment>)}
      </nav>
      <SyncStatus onClick={()=>{setMenu(false);go('settings');window.scrollTo(0,0)}}/>
    </aside>
    <div className="workspace" inert={menu}>
      <header className="topbar">
        <button ref={menuButton} aria-label="展开菜单" className="icon-btn mobile-only" onClick={()=>setMenu(true)}><Menu/></button>
        <a className="mobile-brand" href="#overview" aria-label="Memory Hub 首页" title="Memory Hub"><span className="brand-mark" aria-hidden="true"/><strong>Memory Hub</strong></a>
        <div className="crumb" aria-label="当前位置">{group}<ChevronRight size={13} aria-hidden="true"/><span>{pages[page][0]}</span></div>
        {search}
        <div className="tools">
          {!board && page!=='handoff' && <button className="btn ghost resume-shortcut" title={shortcutLabel} aria-label={shortcutLabel} onClick={()=>go('handoff',shortcutProject?{id:shortcutProject.id}:{}) }><Play/>接续</button>}
          {page!=='coverage' && (!board || memories.length>0 || stats?.sessions>0) && <button className="btn ghost import-action" title="选择要导入的本机历史" disabled={syncing} onClick={()=>open('import')}><RefreshCw className={syncing?'animate-spin':''}/>{syncing?'导入中':'手动导入'}</button>}
          <button className="icon-btn" title={dark?'切换浅色':'切换深色'} aria-label={dark?'切换浅色':'切换深色'} onClick={()=>setTheme(dark?'light':'dark')}>{dark?<Sun/>:<Moon/>}</button>
        </div>
        <WindowControls/>
      </header>
      <main className={board?'board-main':undefined}>
        {error && <ErrorBox error={error} retry={refresh}/>}
        {loading ? !error && <Loading/> : <>
          {page==='overview' && <ProjectDeck projects={tracks}/>}
          {board && <Workbench key={page+JSON.stringify(params)} sourceSlot={sourceSlot} closeMenu={()=>setMenu(false)}/>}
          {page==='backups' && <Backups/>}
          {page==='projects' && <Projects/>}
          {page==='conflicts' && <div className="stack">
            <Heading title="冲突中心" description="核对两条记忆的出处，选择保留、合并或忽略。"/>
            <Conflicts/>
          </div>}
          {page==='coverage' && <Coverage/>}
          {page==='handoff' && <Handoff recent={tracks}/>}
          {page==='settings' && <Settings/>}
        </>}
      </main>
      <footer className="backup-strip">
        <BackupStatus/>
        {stats && <a className="index-size" href="#coverage" title="查看数据来源">
          <span>{stats.projects} 项目</span><span>{stats.sessions} 会话</span><span>{memories.length} 记忆</span>
        </a>}
      </footer>
    </div>
  </div>
}

export default function App() {
  const [view,setView] = useState(route)
  const [data,setData] = useState(null)
  const [error,setError] = useState(null)
  const [version,bump] = useState(0)
  const [revision,setRevision] = useState(0)
  const applied = useRef(0)
  const markChanged = useCallback(()=>setRevision(value=>value+1),[])
  const [syncing,busy] = useState(false)
  const [notice,notify] = useState(null)
  const [layers,show] = useState([])
  const [activeProjectId,setActiveProjectId] = useState('')
  const seq = useRef(0), requests = useRef(0), prevPage = useRef(view.page)
  const open = useCallback((kind,props={})=>{const key=++seq.current;show(old=>[...old.filter(l=>l.kind!=='search'),{kind,props,key}])},[])
  const close = useCallback(()=>show(old=>old.slice(0,-1)),[])
  const toast = useCallback((text,type='ok')=>notify({text,type}),[])
  useEffect(()=>{ if(notice){const timer=setTimeout(()=>notify(null),3600);return ()=>clearTimeout(timer)} },[notice])
  const refresh = useCallback(async({canApply}={})=>{
    // A background read must never supersede a user-initiated refresh.
    const serial = canApply ? requests.current : ++requests.current
    try {
      const state = await api('/state')
      if (canApply && (serial !== requests.current || !canApply())) return
      if(serial===requests.current){setData(state);setError(null);bump(v=>v+1)}
      return state
    } catch(e) { if(serial===requests.current && (!canApply || canApply())) setError(e) }
  },[])
  useEffect(()=>{refresh()},[refresh])
  const ready = Boolean(data)
  useEffect(()=>{
    if (!ready || syncing || layers.length || applied.current === revision) return
    let active = true, timer
    // An edit can begin while /state is in flight. Check on both sides of the request.
    const canApply = () => active && !document.querySelector(
      'dialog[open], .inspector form, .workbench .bulk, main article form, .sync-settings form, .mh-settings [data-editing="true"], .mh-settings[data-editing="true"]'
    )
    async function update(){
      const safe = canApply()
      if (safe && await refresh({canApply})) applied.current = revision
      else if (active) timer = setTimeout(update, safe ? 4000 : 750)
    }
    update()
    return ()=>{active=false; clearTimeout(timer)}
  },[revision,ready,syncing,layers.length,view.page,refresh])
  const go = useCallback((page,params={})=>{
    const query = new URLSearchParams(params).toString()
    show([])
    const hash = '#'+page+(query?'?'+query:'')
    if(location.hash===hash) setView(route())
    else location.hash=hash
  },[])
  useEffect(()=>{ prevPage.current = view.page },[view.page])
  useEffect(()=>{
    const navigate=()=>{
      const next = route()
      setView(next)
      show([])
      if (next.page !== prevPage.current) {
        prevPage.current = next.page
        window.scrollTo(0,0)
      }
    }
    const shortcut=e=>{if (!document.querySelector('.batch-confirm[open]') && (e.ctrlKey||e.metaKey) && e.key.toLowerCase()==='k') {e.preventDefault();open('search')}}
    window.addEventListener('hashchange',navigate);window.addEventListener('keydown',shortcut)
    return ()=>{window.removeEventListener('hashchange',navigate);window.removeEventListener('keydown',shortcut)}
  },[open])
  async function sync(sources){
    busy(true)
    try {
      const result=await api('/sync','POST',{sources})
      const state=await refresh()
      if(state){
        const failed=result.runs.filter(s=>s.status!=='healthy').length
        toast(failed ? `${failed} 个来源未完整导入，请查看数据来源` : `导入完成，共 ${state.stats.sessions} 个会话`,failed?'error':'ok')
        if (failed) go('coverage')
      }
    }catch(e){toast(e.message,'error')}finally{busy(false)}
  }
  const context = {projects:[],memories:[],sources:[],conflicts:[],...data,...view,activeProjectId,setActiveProjectId,loading:!data,error,version,refresh,sync,syncing,go,open,close,toast,notice}
  return <Hub.Provider value={context}>
    <SyncProvider onRevision={markChanged}><Workspace/></SyncProvider>
    {layers.map(layer=><Overlay key={layer.key} layer={layer}/>)}
    {!layers.length && <Notice/>}
  </Hub.Provider>
}
