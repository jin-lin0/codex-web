export const pref = {
  get(key) { try { return localStorage.getItem('desk-' + key) } catch { return null } },
  set(key, value) { try { localStorage.setItem('desk-' + key, value) } catch {} }
}

function optionsKey(chat) { return 'chat-options-' + chat.profile + '-' + chat.id }

export function saveOptions(chat, remove = false) {
  const key = optionsKey(chat)
  if (remove) {
    try { localStorage.removeItem('desk-' + key) } catch {}
    return
  }
  const {model,effort,mode,project} = chat
  pref.set(key,JSON.stringify({model,effort,mode:mode === 'enhanced' ? null : mode,extra:project?.extra}))
}

export function applyOptions(chat) {
  let values
  try { values = JSON.parse(pref.get(optionsKey(chat))) } catch {}
  if (!values) return chat
  chat.model = values.model || ''
  chat.effort = values.effort || ''
  chat.mode = values.mode || undefined
  if (chat.project && Array.isArray(values.extra)) chat.project.extra = values.extra
  return chat
}
