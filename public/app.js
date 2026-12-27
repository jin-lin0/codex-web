import { $, icon } from './render.js'
import { openHistory, persist, pref } from './storage.js'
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

function toast(text) {
  clearTimeout(toastTimer)
  $('toast').textContent = text
  $('toast').hidden = false
  toastTimer = setTimeout(() => $('toast').hidden = true, 3500)
}

function save(chat, remove = false) {
  if (!chat.messages.length) return
  persist(chat, remove).catch(() => toast('浏览器存储不可用，请注意保存重要内容。'))
}

function confirmAction(title, description, fn, name) {
  const dialog = $('action')
  $('actionTitle').textContent = title
  $('actionText').textContent = description
  $('newName').hidden = name === undefined
  $('newName').value = name || ''
  $('confirmAction').textContent = name === undefined ? '确认删除' : '保存'
  $('confirmAction').classList.toggle('destructive', name === undefined)
  $('confirmAction').onclick = () => {
    const value = $('newName').value.trim()
    if (name !== undefined && !value) return $('newName').focus()
    dialog.close()
    fn(value)
  }
  dialog.showModal()
  if (name !== undefined) $('newName').select()
}

function remove(chat) {
  jobs.get(chat.id)?.controller.abort()
  drafts.delete(chat.id)
  chats = chats.filter(c => c !== chat)
  save(chat, true)
  if (chat.messages.length) api('forget', { id: chat.id }).catch(() => {})
}

function renderTitle() {
  const name = nameOf(current)
  $('title').textContent = name
  document.title = name + ' · Codex Web'
}
function renderHistory() { sidebar.history(chats, current, jobs, drafts) }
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
  if (!projects.has(chat.project)) return projects.open(chat)
  if (!profiles.includes(chat.profile)) return toast('请先选择可用的 CLI 配置。')
  const prompt = composer.text.trim()
  if (!retry && !prompt) return
  if (chat.mode === 'enhanced' && !chat.enhancedRoute) {
    return composer.confirmEnhanced(() => send(retry))
  }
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
    if (type === 'approval' || type === 'resolved') renderHistory()
    if (current === chat) messages.refresh()
  })
  jobs.delete(chat.id)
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
  create: () => create(), show, search: renderHistory,
  rename: chat => confirmAction('重命名对话', '', name => {
    chat.name = name
    save(chat)
    renderHistory()
    renderTitle()
  }, nameOf(chat)),
  remove: chat => confirmAction('删除对话', '将从此浏览器删除「' + nameOf(chat) + '」的所有消息。', () => {
    remove(chat)
    if (chat === current) create({ discard: true })
    else renderHistory()
  })
})
$('manage').onclick = () => { composer.closeMenus(); openSettings(profiles, current.profile) }
$('clearAll').onclick = () => {
  $('info').close()
  confirmAction('清空浏览器对话记录', '所有对话都会从当前浏览器删除，正在生成的回答也会停止。', () => {
    for (const chat of chats) remove(chat)
    drafts.clear()
    create({ project: null, discard: true })
    toast('本机浏览器对话已清空')
  })
}
$('newName').onkeydown = e => { if (e.key === 'Enter' && !e.isComposing) $('confirmAction').click() }

$('manage').disabled = true
renderControls()
await Promise.all([
  openHistory().then(history => { chats = history }).catch(() => toast('无法打开浏览器历史，仅在当前页面保留对话。')),
  projects.load().catch(e => toast(e.message))
])
await refresh()
if (!mobile.matches && !composer.text && document.activeElement === document.body) composer.focus()
