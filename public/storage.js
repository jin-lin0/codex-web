import { permissionModes, isElevatedMode } from './rules.js'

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
    persistent: value?.persistent === true,
    limit: Number.isInteger(value?.limit) && value.limit >= 1 && value.limit <= 100 ? value.limit : 100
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
  pref.set(key,JSON.stringify({model,effort,mode:isElevatedMode(mode) ? null : mode,projectId:project?.id,extra:project?.extra}))
}

export function applyOptions(chat) {
  let values
  try { values = JSON.parse(pref.get(optionsKey(chat))) } catch {}
  if (!values) return chat
  chat.model = values.model || ''
  chat.effort = values.effort || ''
  chat.mode = isElevatedMode(values.mode) ? undefined : values.mode || undefined
  if (chat.project?.id && values.projectId===chat.project.id && Array.isArray(values.extra)) chat.project.extra = values.extra
  return chat
}

// One background choice follows the light/dark mode, including OS changes.
export const backgrounds={
  original:['原色','#fefefd','#1e1f20'],
  sand:['暖沙','#faf3e6','#29251f'],
  sage:['青瓷','#edf5ef','#1c2824'],
  sky:['雾蓝','#edf3fb','#1c2533'],
  iris:['紫藤','#f4effa','#292332']
}
export function validBackground(value) {
  return typeof value==='string' && (Object.hasOwn(backgrounds,value) || /^#[0-9a-f]{6}$/i.test(value))
}

export function backgroundChoice() {
  const saved=pref.get('background')
  return validBackground(saved)?saved:'original'
}

// Keep the chosen RGB value where possible. Only move towards a neutral
// endpoint if the requested shade would obscure text in this display mode.
export function backgroundColor(choice,dark) {
  if (!validBackground(choice)) choice='original'
  if (Object.hasOwn(backgrounds,choice)) return backgrounds[choice][dark?2:1]
  const rgb=choice.slice(1).match(/../g).map(v=>parseInt(v,16))
  for (let n=0;n<=100;n++) {
    const shade=rgb.map(v=>Math.round(v+((dark?0:255)-v)*n/100))
    const [r,g,b]=shade.map(v=>v/255).map(v=>v<=.04045?v/12.92:((v+.055)/1.055)**2.4)
    const luminance=.2126*r+.7152*g+.0722*b
    if (dark?luminance<=.04:luminance>=.78) return '#'+shade.map(v=>v.toString(16).padStart(2,'0')).join('')
  }
}

// This module also runs as the render-blocking entry in <head>. Restoring
// appearance must not need the sidebar, the app module or any API responses.
export function themeChoice() {
  const saved=pref.get('theme')
  return saved==='dark' || saved==='light' ? saved : 'system'
}

export function previewTheme(choice=themeChoice(),background=backgroundChoice()) {
  const dark=choice==='dark' || (choice==='system' && matchMedia('(prefers-color-scheme: dark)').matches)
  const root=document.documentElement
  root.dataset.theme=dark?'dark':'light'
  root.toggleAttribute('data-tinted',background!=='original')
  root.style.setProperty('--page-color',backgroundColor(background,dark))
  return root.dataset.theme
}

if (typeof document!=='undefined') previewTheme()
