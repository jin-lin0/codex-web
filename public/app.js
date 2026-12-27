import { $, icon } from './render.js'
import { pref, saveOptions, applyOptions } from './storage.js'
import { api } from './api.js'
import { beginTurn, nameOf, newChat, projectRef, runTurn } from './chat.js'
import { setupSidebar, mobile, hideMobile } from './sidebar.js'
import { setupMessages } from './messages.js'
import { setupProjects } from './projects.js'
import { setupComposer } from './composer.js'
import { setupSettings } from './settings.js'
import { setupChoices } from './choices.js'

const jobs = new Map()
const drafts = new Map()
let current = newChat(), chats = [], profiles = [], toastTimer
let listedProfile, listing, cursor, searching, selected
const handle = ({id,profile}) => ({id,profile})

function toast(text) {
  clearTimeout(toastTimer)
  $('toast').textContent = text
  $('toast').hidden = false
  toastTimer = setTimeout(() => $('toast').hidden = true, 3500)
}

function save(chat) {
  if (chat.messages.length) saveOptions(chat)
}

function search() {
  clearTimeout(searching)
  renderHistory()
  searching = setTimeout(()=>loadHistory(),250)
}

async function loadHistory(more = false) {
  clearTimeout(searching)
  listing?.abort()
  const profile = current.profile
  listedProfile = profile
  const query = $('search').value.trim().toLowerCase().slice(0,256)
  const controller = new AbortController()
  listing = controller
  $('reloadHistory').disabled = true
  if (!more) cursor = null
  $('moreHistory').hidden = true
  try {
    if (!profiles.includes(profile)) return
    const result = await api('listChats',{profile,cursor:more ? cursor : undefined,query:query || undefined},controller.signal)
    if (controller.signal.aborted || profile !== current.profile) return
    const existing = new Map(chats.filter(c=>c.profile===profile).map(c=>[c.id,c]))
    if (!more && !query) {
      const ids = new Set(result.items.map(item=>item.id))
      chats = chats.filter(c=>c.profile !== profile || !c.stored || jobs.has(c.id) || c===current
        || drafts.has(c.id) || ids.has(c.id))
    }
    for (const item of result.items) {
      const prior = existing.get(item.id)
      if (prior) {
        if (query) prior.match = query
        if (jobs.has(item.id)) continue
        prior.stored = true
        prior.native = item.native
        prior.updated = Math.max(prior.updated || 0,item.updated)
        prior.name = item.name
        if (prior===current) renderTitle()
      } else {
        chats.push(applyOptions({...item,stored:true,messages:[],match:query}))
      }
    }
    cursor = result.nextCursor
    renderHistory()
  } catch(e) {
    if (!controller.signal.aborted) toast(e.message)
  } finally {
    if (listing === controller) {
      $('reloadHistory').disabled = false
      $('moreHistory').hidden = !cursor
    }
  }
}

async function openChat(chat) {
  if (!chat.stored || jobs.has(chat.id) || (!chat.stale && chat.messages.at(-1)?.error)) return show(chat)
  if (chat.loading) return
  selected = chat
  chat.loading = true
  renderHistory()
  try {
    const data = await api('openChat',handle(chat))
    if (selected !== chat) return
    Object.assign(chat,applyOptions(data),{stale:false,readOnly:data.readOnly,confirmProvider:data.confirmProvider})
    show(chat)
    if (chat.readOnly) toast(chat.readOnly)
  } catch(e) {
    toast(e.message)
  } finally {
    chat.loading = false
    renderHistory()
  }
}

function confirmAction(title, description, fn, name, label) {
  const dialog = $('action')
  $('actionTitle').textContent = title
  $('actionText').textContent = description
  $('newName').hidden = name === undefined
  $('newName').value = name || ''
  $('confirmAction').textContent = label || (name === undefined ? '确认删除' : '保存')
  $('confirmAction').classList.toggle('destructive', name === undefined && !label)
  $('confirmAction').onclick = () => {
    const value = $('newName').value.trim()
    if (name !== undefined && !value) return $('newName').focus()
    dialog.close()
    Promise.resolve(fn(value)).catch(e => toast(e.message))
  }
  dialog.showModal()
  if (name !== undefined) $('newName').select()
}

async function remove(chat) {
  if (chat.stored) await api('archiveChat',handle(chat))
  if (chat.messages.length && !chat.stored) await api('forget',handle(chat)).catch(()=>{})
  drafts.delete(chat.id)
  chats = chats.filter(c=>c!==chat)
  saveOptions(chat,true)
  if (chat === current) create({discard:true})
  else renderHistory()
}

function renderTitle() {
  const name = nameOf(current)
  $('title').textContent = name
  document.title = name + ' · Codex Web'
}
function renderHistory() {
  if (listedProfile !== current.profile) loadHistory()
  const rows = chats.filter(c=>c.profile===current.profile).sort((a,b)=>b.updated-a.updated)
  sidebar.history(rows, current, jobs, drafts)
}
function renderControls() {
  composer.render(current, profiles, projects, jobs.has(current.id))
}

function rememberDraft() {
  const value = composer.text
  if (value) drafts.set(current.id, value)
  else drafts.delete(current.id)
  if (current.messages.length) return
  chats = chats.filter(c => c !== current)
  if (value.trim()) {
    current.updated = Date.now()
    chats.unshift(current)
  }
}

function show(chat, { discard = false, append = false } = {}) {
  selected = null
  const switching = current !== chat
  if (switching && !discard) rememberDraft()
  current = chat
  if (chat.profile) pref.set('profile', chat.profile)
  composer.closeMenus()
  hideMobile()
  if (switching) composer.setText(drafts.get(chat.id) || '')
  renderTitle()
  renderHistory()
  messages.render(chat, jobs.get(chat.id), append)
  renderControls()
  if (!mobile.matches) composer.focus()
}

function create({ profile = current.profile, project = current.project, discard = false, mode } = {}) {
  $('search').value = ''
  if (!profiles.includes(profile)) profile = profiles[0] || ''
  show(newChat(profile, project, mode), { discard })
}

function chooseProfile(profile, connectionChanged = false) {
  if (profile !== current.profile || connectionChanged) {
    // Keep the chosen mode, but never transfer a provider confirmation.
    if (current.messages.length) return create({ profile, mode: current.mode })
    selected = null
    $('search').value = ''
    current.profile = profile
    current.enhancedRoute = undefined
    current.model = current.effort = ''
    if (drafts.has(current.id)) drafts.set(current.id, composer.text)
    pref.set('profile', profile)
  }
  hideMobile()
  composer.closeMenus()
  renderControls()
  renderHistory()
  composer.focus()
}

function chooseProject(project) {
  if (current.messages.length && current.project?.id !== project?.id) return create({ project })
  const previous = current.project
  current.project = projectRef(project)
  if (!project || !previous) {
    current.mode = undefined
    current.enhancedRoute = undefined
  }
  save(current)
  if (previous && current.messages.length && JSON.stringify(previous.extra || []) !== JSON.stringify(current.project.extra)) {
    toast('已更新工作目录。历史消息保留，下次提问时使用新范围。')
  }
  renderControls()
  renderHistory()
  composer.focus()
}

async function refresh() {
  $('refresh').disabled = true
  let warning = ''
  try {
    profiles = (await api('profiles')).profiles
    if (!profiles.length) warning = '还没有可用配置，请在右上角的配置管理中新建。'
  } catch (e) { profiles = []; warning = e.message }
  $('notice').hidden = !warning
  $('notice').textContent = warning
  $('connection').dataset.status = warning ? 'error' : 'ok'
  $('connection').querySelector('b').textContent = warning ? '配置不可用' : '本机已连接'
  $('refresh').disabled = false
  $('manage').disabled = false
  if (!current.profile) {
    const remembered = pref.get('profile')
    current.profile = profiles.includes(remembered) ? remembered : profiles[0] || ''
  }
  renderControls()
  renderHistory()
}

async function send(retry = false) {
  const chat = current
  const job = jobs.get(chat.id)
  if (job) return job.controller.abort()
  if (chat.readOnly) return toast(chat.readOnly)
  if (chat.stale) return openChat(chat)
  if (!projects.has(chat.project)) return projects.open(chat)
  if (!profiles.includes(chat.profile)) return toast('请先选择可用的 CLI 配置。')
  const prompt = composer.text.trim()
  if (!retry && !prompt) return
  if (chat.confirmProvider) {
    return confirmAction('继续 CLI 会话', '历史消息将随问题发往 '+chat.confirmProvider+'。请核对当前连接。',async()=>{
      if (current !== chat) return
      const linked = await api('attachChat',{...handle(chat),route:chat.route})
      if (current !== chat) return
      chat.confirmProvider = null
      chat.revision = linked.revision
      if (chat.messages.length !== linked.messages.length) return openChat(chat)
      await send(retry)
    },undefined,'确认并发送')
  }
  if (chat.mode === 'enhanced' && !chat.enhancedRoute) {
    return composer.confirmEnhanced(() => send(retry))
  }
  if (chat.loading) return
  const turn = beginTurn(chat, prompt, retry)
  jobs.set(chat.id, turn)
  if (!retry) {
    composer.setText('')
    drafts.delete(chat.id)
  }
  chats = [chat, ...chats.filter(c => c !== chat)]
  save(chat)
  show(chat, { append: !retry })
  await runTurn(chat, turn, type => {
    if (type === 'ready') save(chat)
    if (type === 'warning') toast(turn.warning)
    if (type === 'approval' || type === 'resolved') renderHistory()
    if (current === chat) messages.refresh()
  })
  jobs.delete(chat.id)
  if (chat.stale && current === chat && !composer.text) {
    composer.setText(turn.request.prompt)
    toast('会话已有更新，问题已放回输入框。请重新打开对话。')
  }
  if (turn.projectExpired) {
    projects.invalidate(chat.project)
    if (current !== chat && current.project?.id === chat.project.id) renderControls()
  }
  if (chats.includes(chat)) save(chat)
  renderHistory()
  if (current === chat) {
    messages.finish(chat, turn.answer)
    renderControls()
  }
}

document.querySelectorAll('[data-icon]').forEach(n => n.append(icon(n.dataset.icon)))
setupChoices()
document.querySelectorAll('dialog .close').forEach(n => n.onclick = () => n.closest('dialog').close())
const openSettings = setupSettings(api, toast, refresh, chooseProfile, () => composer.reloadDefaults())
const projects = setupProjects(chooseProject)
const messages = setupMessages(() => current.messages.at(-1)?.needsNewChat ? create() : send(true))
const composer = setupComposer({
  submit: () => send(), chooseProfile, refresh, chooseProject: () => projects.open(current), toast,
  changeMode(mode, enhancedRoute) {
    if (jobs.has(current.id)) return
    current.mode = mode
    current.enhancedRoute = enhancedRoute
    save(current)
    renderControls()
    composer.focus()
  },
  changeOptions(chat, model, effort) {
    chat.model = model
    chat.effort = effort
    if (chats.includes(chat)) save(chat)
    if (chat === current) renderControls()
  }
})
const sidebar = setupSidebar({
  create: () => create(), show:openChat, search,
  rename: chat => confirmAction('重命名对话', '', async name => {
    if (chat.stored) await api('renameChat',{...handle(chat),name})
    chat.name = name
    renderHistory()
    renderTitle()
  }, nameOf(chat)),
  remove: chat => chat.native
    ? confirmAction('归档对话','将「'+nameOf(chat)+'」移至 CLI 归档。',()=>remove(chat),undefined,'归档')
    : confirmAction('删除对话','将删除「'+nameOf(chat)+'」及其仅聊天记录。',()=>remove(chat))
})
$('reloadHistory').onclick = () => loadHistory()
$('moreHistory').onclick = () => loadHistory(true)
$('manage').onclick = () => { composer.closeMenus(); openSettings(profiles, current.profile) }
$('clearAll').onclick = () => {
  $('info').close()
  const profile = current.profile
  const targets = chats.filter(c=>c.profile===profile && !c.native && c.stored && !jobs.has(c.id))
  if (!targets.length) return toast('当前配置没有可清空的仅聊天记录')
  confirmAction('清空仅聊天记录','将删除 '+profile+' 下的 '+targets.length+' 条仅聊天记录。原生会话会保留。',async()=>{
    for (const chat of targets) await remove(chat)
    toast('仅聊天记录已清空')
  })
}
$('newName').onkeydown = e => { if (e.key === 'Enter' && !e.isComposing) $('confirmAction').click() }

$('manage').disabled = true
renderControls()
await projects.load().catch(e => toast(e.message))
await refresh()
if (!mobile.matches && !composer.text && document.activeElement === document.body) composer.focus()
