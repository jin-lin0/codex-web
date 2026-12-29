import { permissionModes, requiresConfirmation } from './rules.js'

export const pref = {
  get(key) { try { return localStorage.getItem('desk-' + key) } catch { return null } },
  set(key, value) { try { localStorage.setItem('desk-' + key, value) } catch {} }
}

let pageStart
export function startPreferences() {
  let value = pageStart
  if (!value) {
    try { value = JSON.parse(pref.get('new-chat')) } catch {}
  }
  return {
    mode: typeof value?.mode==='string' && Object.hasOwn(permissionModes,value.mode) ? value.mode : 'auto',
    goal: value?.goal === true,
    limit: Number.isInteger(value?.limit) && value.limit >= 1 && value.limit <= 100 ? value.limit : 12
  }
}

export function saveStartPreferences(value) {
  const data = JSON.stringify(value)
  pref.set('new-chat',data)
  pageStart = pref.get('new-chat')===data ? undefined : value
  return !pageStart
}

const defaultView = {log:'auto', tool:'closed', handoff:'closed'}
let currentView
export function viewPreferences() {
  if (!currentView) {
    try { currentView = JSON.parse(pref.get('details')) } catch {}
    currentView = {...defaultView,...currentView}
  }
  return {...currentView}
}

export function defaultOpen(kind,automatic=false) {
  const value = viewPreferences()[kind]
  return value==='open' || (value==='auto' && automatic)
}

export function saveView(value) {
  currentView = value
  const data = JSON.stringify(value)
  pref.set('details',data)
  for (const node of document.querySelectorAll('#messages details[data-view]')) {
    node.open = defaultOpen(node.dataset.view,node.dataset.auto==='true')
  }
  return pref.get('details')===data
}

function optionsKey(chat) { return 'chat-options-' + chat.profile + '-' + chat.id }

export function saveOptions(chat, remove = false) {
  const key = optionsKey(chat)
  if (remove) {
    try { localStorage.removeItem('desk-' + key) } catch {}
    return
  }
  const {model,effort,mode,project} = chat
  pref.set(key,JSON.stringify({model,effort,mode:requiresConfirmation(mode) ? null : mode,extra:project?.extra}))
}

export function applyOptions(chat) {
  let values
  try { values = JSON.parse(pref.get(optionsKey(chat))) } catch {}
  if (!values) return chat
  chat.model = values.model || ''
  chat.effort = values.effort || ''
  chat.mode = requiresConfirmation(values.mode) ? undefined : values.mode || undefined
  if (chat.project && Array.isArray(values.extra)) chat.project.extra = values.extra
  return chat
}
