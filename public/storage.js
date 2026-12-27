import { limits } from './rules.js'

export const pref = {
  get(key) { try { return localStorage.getItem('desk-' + key) } catch { return null } },
  set(key, value) { try { localStorage.setItem('desk-' + key, value) } catch {} }
}

let database

export async function openHistory() {
  database = await new Promise((resolve,reject) => {
    // Keep the original database name across the Codex Web rename.
    const request = indexedDB.open('codex-desk', 1)
    request.onupgradeneeded = () => request.result.createObjectStore('chats', {keyPath:'id'})
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
  return new Promise((resolve, reject) => {
    const query = database.transaction('chats').objectStore('chats').getAll()
    query.onsuccess = () => resolve(query.result.sort((a,b) => b.updated - a.updated))
    query.onerror = () => reject(query.error)
  })
}

export function persist(chat, remove = false) {
  return new Promise((resolve, reject) => {
    if (!database) return reject(new Error('Storage unavailable'))
    const tx = database.transaction('chats', 'readwrite')
    const store = tx.objectStore('chats')
    if (remove) store.delete(chat.id)
    else store.put(chat.mode === 'enhanced' ? {...chat, mode:undefined, enhancedRoute:undefined} : chat)
    tx.oncomplete = resolve
    tx.onabort = () => reject(tx.error)
  })
}

export function recentContext(messages) {
  const result = []
  let length = 0
  for (let i = messages.length - 1; i > 0; i -= 2) {
    const user = messages[i-1], answer = messages[i]
    if (answer.error || answer.stopped || !answer.text) continue
    length += answer.text.length + user.text.length
    if (length > limits.context || result.length >= limits.turns * 2) break
    result.unshift({role:'user', text:user.text}, {role:'assistant', text:answer.text})
  }
  return result
}
