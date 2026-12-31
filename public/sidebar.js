import { $, el, icon, button } from './render.js'
import { nameOf } from './chat.js'
import { pref, backgroundChoice, backgroundColor } from './storage.js'
import { workspaceKey } from './projects.js'

export const mobile = matchMedia('(max-width:780px)')

const scheme = matchMedia('(prefers-color-scheme: dark)')
export function previewTheme(choice,background=backgroundChoice()) {
  const value = choice === 'system' ? (scheme.matches ? 'dark' : 'light') : choice
  const root=document.documentElement
  root.dataset.theme=value
  root.toggleAttribute('data-tinted',background!=='original')
  root.style.setProperty('--page-color',backgroundColor(background,value==='dark'))
  return value
}
export function setTheme(choice) {
  pref.set('theme',choice)
  const value=previewTheme(choice)
  $('theme').replaceChildren(icon(value === 'dark' ? 'sun' : 'moon'))
  $('theme').title = value === 'dark' ? '切换浅色模式' : '切换深色模式'
  $('theme').setAttribute('aria-label', $('theme').title)
}

function sidebar(open) {
  const overlay = mobile.matches && open
  $('shell').classList.toggle('mobile-open', overlay)
  $('shell').classList.toggle('collapsed', !mobile.matches && !open)
  $('scrim').hidden = !overlay
  document.querySelector('main').inert = overlay
  $('expand').setAttribute('aria-expanded', String(open))
}
export function hideMobile() {
  if (mobile.matches) sidebar(false)
}

function setupResize() {
  const handle=$('railResize')
  let preferred=Number(pref.get('rail-width')) || 268
  const maxWidth=()=>Math.max(268,Math.min(408,innerWidth-540))
  function apply(value) {
    const width=Math.round(Math.max(232,Math.min(value,maxWidth())))
    $('shell').style.setProperty('--rail',width+'px')
    handle.setAttribute('aria-valuemax',String(maxWidth()))
    handle.setAttribute('aria-valuenow',String(width))
  }
  function commit() {
    preferred=Number(handle.getAttribute('aria-valuenow'))
    pref.set('rail-width',String(preferred))
  }
  handle.title='拖动调整侧栏宽度，双击还原'
  handle.onpointerdown=e=>{
    if (e.button!==0 || mobile.matches) return
    e.preventDefault()
    handle.setPointerCapture(e.pointerId)
    $('shell').classList.add('resizing')
  }
  handle.onpointermove=e=>{ if (handle.hasPointerCapture(e.pointerId)) apply(e.clientX) }
  handle.onlostpointercapture=()=>{
    $('shell').classList.remove('resizing')
    commit()
  }
  handle.ondblclick=()=>{ apply(268); commit() }
  handle.onkeydown=e=>{
    if (!['ArrowLeft','ArrowRight','Home','End','Enter'].includes(e.key)) return
    e.preventDefault()
    const width=Number(handle.getAttribute('aria-valuenow'))
    apply({ArrowLeft:width-12,ArrowRight:width+12,Home:232,End:maxWidth(),Enter:268}[e.key])
    commit()
  }
  apply(preferred)
  window.addEventListener('resize',()=>apply(preferred))
}

function shortTime(value) {
  if (!value) return ''
  const then=new Date(value)
  if (Number.isNaN(then.getTime())) return ''
  const now=new Date()
  if (now.toDateString()===then.toDateString()) return then.toTimeString().slice(0,5)
  now.setDate(now.getDate()-1)
  if (now.toDateString()===then.toDateString()) return '昨天'
  return (then.getMonth()+1)+'/'+then.getDate()
}

let menu, anchor
function dismissMenu(restore=false) {
  if (!menu) return
  menu.remove()
  anchor.setAttribute('aria-expanded','false')
  if (restore) anchor.focus({preventScroll:true})
  menu=anchor=null
}
function showActions(chat,trigger,actions) {
  if (anchor===trigger) return dismissMenu()
  dismissMenu()
  anchor=trigger
  trigger.setAttribute('aria-expanded','true')
  menu=el('div','chat-actions')
  menu.setAttribute('role','menu')
  menu.setAttribute('aria-label','对话操作')
  const rename=button('edit','重命名',()=>{dismissMenu(); actions.rename(chat)},'重命名')
  const archive=button('archive','归档对话',()=>{dismissMenu(); actions.remove(chat,'archiveChat')},'归档对话')
  const remove=button('trash','删除对话',()=>{dismissMenu(); actions.remove(chat,'deleteChat')},'删除对话')
  remove.className='danger'
  const pin=button('pin',chat.pinned?'取消置顶':'置顶',()=>{dismissMenu();actions.pin(chat)},chat.pinned?'取消置顶':'置顶')
  menu.append(rename)
  if (chat.stored) menu.append(pin)
  if (chat.stored) menu.append(archive)
  menu.append(remove)
  for (const item of menu.children) item.setAttribute('role','menuitem')
  $('sidebar').append(menu)
  const rect=trigger.getBoundingClientRect()
  const x=Math.max(8,rect.right-menu.offsetWidth)
  const below=rect.bottom+menu.offsetHeight+8<=innerHeight
  menu.style.left=x+'px'
  menu.style.top=(below?rect.bottom+4:rect.top-menu.offsetHeight-4)+'px'
  menu.onkeydown=e=>{
    if (e.key==='Escape') {
      e.preventDefault()
      e.stopPropagation()
      return dismissMenu(true)
    }
    if (e.key==='ArrowDown'||e.key==='ArrowUp') {
      e.preventDefault()
      const items=Array.from(menu.children)
      const index=items.indexOf(document.activeElement)
      items[(index+(e.key==='ArrowDown'?1:-1)+items.length)%items.length].focus()
    }
  }
  rename.focus({preventScroll:true})
}

function jobLabel(job,chat) {
  if (!job && chat?.teamActive) return chat.teamWaiting?'待处理':'执行中'
  if (!job) return ''
  if (!job.approvals.size) return '生成中'
  return [...job.approvals.values()].some(item=>item.kind==='question') ? '待回答' : '待审批'
}

function historyRow(chat, job, active, actions, text) {
  const draft = !chat.stored && !chat.messages.length
  const title = draft && !chat.name && text ? text.trim().replace(/\s+/g, ' ').slice(0, 55) : nameOf(chat)
  const waiting = !!job?.approvals.size || (chat.teamActive && chat.teamWaiting)
  const running = !!job || chat.teamActive
  const row = el('div', 'history-row' + (active ? ' active' : ''))
  row.dataset.chatId=chat.id
  const status = jobLabel(job,chat) || (chat.loading ? '读取中' : draft ? '草稿' : '')
  const extra = chat.project?.extra || []
  const label = [status, title, chat.project?.name, ...extra.map(p=>p.name), chat.profile].filter(Boolean).join(' · ')
  const glyph = waiting ? 'alert' : running || chat.loading ? 'refresh' : draft ? 'edit' : chat.pinned ? 'pin' : chat.native ? 'terminal' : 'chat'
  const open = button(glyph, label, () => actions.show(chat))
  if (active) open.setAttribute('aria-current', 'true')
  if (running) open.className = waiting ? 'waiting' : 'running'
  const lines = el('span', 'history-text')
  const line=el('span','history-name')
  if (status) line.append(el('b','history-status',status))
  line.append(el('span','',title))
  lines.append(line)
  const context = el('span', 'history-project')
  context.hidden=!chat.project
  if (chat.project) context.append(icon('folder'))
  context.append(el('span', '', [chat.profile, chat.project?.name].filter(Boolean).join(' · ') + (extra.length ? ' +' + extra.length : '')))
  lines.append(context)
  open.append(lines)
  const time=el('time','chat-time',shortTime(chat.updated))
  if (chat.updated) time.title=new Date(chat.updated).toLocaleString()
  const more=el('button','icon-btn chat-more','•••')
  more.title='对话操作'
  more.setAttribute('aria-label','对话操作 · '+title)
  more.setAttribute('aria-haspopup','menu')
  more.setAttribute('aria-expanded','false')
  more.disabled=running || !!chat.loading
  more.onclick=()=>showActions(chat,more,actions)
  row.oncontextmenu=e=>{
    if (more.disabled) return
    e.preventDefault()
    showActions(chat,more,actions)
  }
  row.append(open,time,more)
  return row
}

// Use the same scoped list and open action as the sidebar. Never issue a
// second history request or lose a draft when resuming from the home screen.
function recentChats(chats,current,jobs,actions) {
  if (current.messages.length) {
    $('resumeShelf').hidden=true
    $('resumeList').replaceChildren()
    return
  }
  const hour=new Date().getHours()
  const greeting=hour<5 || hour>=18?'晚上好':hour<9?'早上好':hour<12?'上午好':'下午好'
  $('salutation').replaceChildren(icon(hour<5 || hour>=18 ? 'moon':'sun'),greeting)
  const scope=workspaceKey(current.project)
  const items=chats.filter(chat=>chat!==current && (chat.stored || jobs.has(chat.id))
    && (!scope || workspaceKey(chat.project)===scope)).slice(0,3)
  $('resumeShelf').hidden=!items.length
  $('resumeTitle').textContent=scope?'继续项目对话':'继续对话'
  $('resumeList').replaceChildren(...items.map(chat=>{
    const job=jobs.get(chat.id)
    const title=nameOf(chat)
    const action=button(job?.approvals.size?'alert':job?'refresh':chat.native?'terminal':'chat',
      title,()=>actions.show(chat))
    const status=jobLabel(job,chat)
    action.classList.toggle('running',!!job)
    action.classList.toggle('waiting',!!job?.approvals.size)
    action.append(el('span','resume-title',title))
    if (chat.project && !scope && !status) action.append(el('span','resume-folder',chat.project.name))
    if (status) action.append(el('span','history-status',status))
    else action.append(el('time','',chat.loading?'读取中…':shortTime(chat.updated)))
    action.append(icon('arrow'))
    action.setAttribute('aria-label',[title,status,chat.project?.name].filter(Boolean).join(' · '))
    return action
  }))
}

function projectGroup(group,chats,current,jobs,drafts,actions,query) {
  const section=el('section','project-group')
  const foldKey='fold-project-'+group.key
  const header=el('div','project-row')
  const active=workspaceKey(current.project)===group.signature
  header.classList.toggle('selected',active)
  header.classList.toggle('missing',group.missing)
  const title=el('button','project-toggle')
  title.title=[group.name,...group.dirs.map(d=>d.path)].join('\n')
  title.setAttribute('aria-label',group.name+'，'+group.dirs.length+' 个目录')
  title.append(icon('chevron'),icon(group.missing?'alert':'folder'),el('span','',group.name))
  if (group.missing) title.append(el('small','','待确认'))
  else if (group.dirs.length>1) title.append(el('small','','+'+(group.dirs.length-1)))
  const pending=chats.some(c=>jobs.get(c.id)?.approvals.size || c.teamActive && c.teamWaiting)
  if (pending) title.classList.add('waiting')
  const edit=button('edit','编辑项目 '+group.name,()=>actions.editProject(group))
  edit.className='icon-btn edit-project'
  const add=button('plus','在「'+group.name+'」中新建对话',()=>actions.projectChat(group))
  add.className='icon-btn project-chat'
  const team=button('team','团队协作 · '+group.name,()=>actions.team(group))
  team.className='icon-btn project-team'
  team.setAttribute('aria-haspopup','dialog')
  header.append(title,edit,team,add)
  const children=el('div','project-chats')
  for (const chat of chats) children.append(historyRow(chat,jobs.get(chat.id),chat===current,actions,drafts.get(chat.id)))
  function expand(open) {
    title.setAttribute('aria-expanded',String(open))
    children.hidden=!open
  }
  expand(!!query || pref.get(foldKey)!=='1')
  title.onclick=()=>{
    expand(children.hidden)
    pref.set(foldKey,children.hidden?'1':'0')
  }
  section.append(header,children)
  return section
}

export function setupSidebar(actions) {
  setupResize()
  document.addEventListener('pointerdown',e=>{
    if (menu && !menu.contains(e.target) && !anchor.contains(e.target)) dismissMenu()
  })
  document.addEventListener('focusin',e=>{
    if (menu && !menu.contains(e.target) && !anchor.contains(e.target)) dismissMenu()
  })
  $('historyScroll').addEventListener('scroll',()=>dismissMenu())
  window.addEventListener('resize',()=>dismissMenu())
  setTheme(pref.get('theme') || 'system')
  scheme.onchange = () => { if (pref.get('theme')==='system') setTheme('system') }
  $('theme').onclick = () => setTheme(document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark')
  $('expand').onclick = () => { sidebar(true); $('collapse').focus() }
  $('collapse').onclick = $('scrim').onclick = () => { sidebar(false); $('expand').focus() }
  mobile.onchange = () => sidebar(!mobile.matches)
  $('newChat').onclick = $('quickNew').onclick = actions.create
  $('addProject').onclick = actions.addProject
  const search=$('search')
  search.oninput=actions.search
  function searchKeys(e) {
    if (e.isComposing) return
    if (e.key==='Escape' && (search.value || e.target===search)) {
      e.preventDefault()
      e.stopPropagation()
      if (search.value) {
        search.value=''
        actions.search()
        search.focus()
      } else {
        hideMobile()
        $('prompt').focus()
      }
      return
    }
    if (!search.value.trim() || !['ArrowDown','ArrowUp','Enter'].includes(e.key)) return
    const rows=Array.from($('historyScroll').querySelectorAll('.history-row > button:first-child')).filter(row=>row.getClientRects().length)
    if (!rows.length) return
    const index=rows.indexOf(e.target)
    if (index<0 && e.target!==search) return
    if (e.key==='Enter') {
      if (index===-1) { e.preventDefault(); rows[0].click() }
      return
    }
    e.preventDefault()
    const next=e.key==='ArrowDown'?index+1:index-1
    ;(rows[next] || search).focus()
  }
  search.onkeydown=searchKeys
  $('historyScroll').onkeydown=searchKeys
  $('about').onclick = () => $('info').showModal()
  if (!/Mac/.test(navigator.platform)) $('shortcut').textContent = 'Ctrl K'
  document.addEventListener('keydown', e => {
    if (document.querySelector('dialog[open]') || e.isComposing) return
    if (e.key === 'Escape' && !$('scrim').hidden) $('scrim').click()
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
      e.preventDefault()
      sidebar(true)
      $('search').select()
    }
  })
  return {
    history(chats, current, jobs, drafts, projects) {
      recentChats(chats,current,jobs,actions)
      const focused=document.activeElement.closest('.history-row')?.dataset.chatId
      dismissMenu()
      const query = $('search').value.trim().toLowerCase()
      const list = $('historyList')
      const waiting = chats.filter(chat => chat !== current && jobs.get(chat.id)?.approvals.size).length
      $('expand').classList.toggle('pending', waiting > 0)
      $('expand').title = waiting ? '展开侧栏，' + waiting + ' 个对话待审批' : '展开侧栏'
      $('expand').setAttribute('aria-label', $('expand').title)
      $('historyTitle').textContent = query ? '搜索结果' : projects.length ? '其他对话' : '最近对话'
      const matches = text => text?.toLowerCase().includes(query)
      const rows = document.createDocumentFragment()
      const groups = new Map(projects.map(project=>[project.signature,{
        project,chats:[],match:!query || matches(project.name) || project.dirs.some(dir=>matches(dir.name))
      }]))
      for (const chat of chats) {
        const draft = drafts.get(chat.id)
        const group = groups.get(workspaceKey(chat.project))
        if (query && !group?.match && chat.match !== query && ![nameOf(chat), chat.profile, chat.project?.name, draft].some(matches)
          && !chat.project?.extra?.some(p => matches(p.name))
          && !chat.messages.some(item => matches(item.text))) continue
        if (group) group.chats.push(chat)
        else rows.append(historyRow(chat, jobs.get(chat.id), chat===current, actions, draft))
      }
      const folders = document.createDocumentFragment()
      for (const {project,chats:items,match} of groups.values()) {
        if (match || items.length) folders.append(projectGroup(project,items,current,jobs,drafts,actions,query))
      }
      const found = !!folders.childElementCount
      $('addProject').classList.toggle('first-project', !projects.length && !query)
      $('projectGroups').replaceChildren(folders)
      if (!rows.childElementCount && !found) {
        const blank = el('div', 'blank')
        blank.append(icon(query ? 'search' : 'chat'), query ? '没有匹配的对话' : projects.length ? '暂无其他对话' : '还没有对话')
        rows.append(blank)
      }
      list.replaceChildren(rows)
      if (focused) {
        const row=Array.from($('historyScroll').querySelectorAll('.history-row')).find(row=>row.dataset.chatId===focused)
        row?.firstElementChild.focus({preventScroll:true})
      }
    }
  }
}
