import { $, el, icon, button } from './render.js'
import { nameOf } from './chat.js'
import { pref } from './storage.js'
import { workspaceKey } from './projects.js'

export const mobile = matchMedia('(max-width:780px)')

function theme(value) {
  document.documentElement.dataset.theme = value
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

function historyRow(chat, job, active, actions, text) {
  const draft = !chat.stored && !chat.messages.length
  const title = draft && !chat.name && text ? text.trim().replace(/\s+/g, ' ').slice(0, 55) : nameOf(chat)
  const waiting = !!job?.approvals.size
  const row = el('div', 'history-row' + (active ? ' active' : ''))
  const question = waiting && [...job.approvals.values()].some(item=>item.kind==='question')
  const status = question ? '待回答' : waiting ? '待审批' : job ? '生成中' : chat.loading ? '读取中' : draft ? '草稿' : ''
  const extra = chat.project?.extra || []
  const label = [status, title, chat.project?.name, ...extra.map(p=>p.name), chat.profile].filter(Boolean).join(' · ')
  const glyph = waiting ? 'alert' : job || chat.loading ? 'refresh' : draft ? 'edit' : chat.native ? 'terminal' : 'chat'
  const open = button(glyph, label, () => actions.show(chat))
  if (active) open.setAttribute('aria-current', 'true')
  if (job) open.className = waiting ? 'waiting' : 'running'
  const lines = el('span', 'history-text')
  lines.append(el('span', '', (status ? status + ' · ' : '') + title))
  const context = el('span', 'history-project')
  if (chat.project) context.append(icon('folder'))
  context.append(el('span', '', [chat.profile, chat.project?.name].filter(Boolean).join(' · ') + (extra.length ? ' +' + extra.length : '')))
  lines.append(context)
  open.append(lines)
  const edit = button('edit', '重命名', () => actions.rename(chat))
  const del = chat.native ? button('archive','归档对话',()=>actions.remove(chat)) : button('trash', '删除对话', () => actions.remove(chat))
  edit.disabled = del.disabled = !!job || !!chat.loading
  edit.className = del.className = 'icon-btn'
  row.append(open, edit, del)
  return row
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
  const pending=chats.some(c=>jobs.get(c.id)?.approvals.size)
  if (pending) title.classList.add('waiting')
  const edit=button('edit','编辑项目 '+group.name,()=>actions.editProject(group))
  edit.className='icon-btn edit-project'
  const add=button('plus','在「'+group.name+'」中新建对话',()=>actions.projectChat(group))
  add.className='icon-btn project-chat'
  header.append(title,edit,add)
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
  theme(pref.get('theme') || (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'))
  $('theme').onclick = () => {
    const value = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark'
    theme(value)
    pref.set('theme', value)
  }
  $('expand').onclick = () => { sidebar(true); $('collapse').focus() }
  $('collapse').onclick = $('scrim').onclick = () => { sidebar(false); $('expand').focus() }
  mobile.onchange = () => sidebar(!mobile.matches)
  $('newChat').onclick = $('quickNew').onclick = actions.create
  $('addProject').onclick = actions.addProject
  $('search').oninput = actions.search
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
      if (!projects.length && !query) {
        const add=button('folder','添加项目',actions.addProject,'添加项目')
        add.className='project-empty'
        folders.append(add)
      }
      $('projectGroups').replaceChildren(folders)
      if (!rows.childElementCount && !(query && found)) {
        const blank = el('div', 'blank')
        blank.append(icon(query ? 'search' : 'chat'), query ? '没有匹配的对话' : projects.length ? '暂无其他对话' : '还没有对话')
        rows.append(blank)
      }
      list.replaceChildren(rows)
    }
  }
}
