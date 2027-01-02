// Shared by browser controls and server validation. The server always validates again.
export const limits = Object.freeze({ prompt: 64000, images: 4, imageBytes: 2 * 1024 * 1024 })
export const permissionModes = Object.freeze({
  chat: '仅聊天', workspace: '工作区模式', ask: '按需审批', enhanced: '增强访问', full: '无沙箱'
})
export function isElevatedMode(mode) { return mode==='enhanced' || mode==='full' }
export function defaultMode(project) { return project ? 'workspace' : 'chat' }
// Match directory components only. A file named "build" is often a script.
export function isBuildOutput(path) {
  return /(?:^|\/)(?:dist|build|coverage)\//i.test(path)
}
// Only carry the reason that belongs to the native thread, never the raw error.
export function relayHandoff(source) {
  if (source?.compactionUnsupported) return {compactionUnsupported:true}
  if (source?.sessionLimit) return {sessionLimit:source.sessionLimit}
}
// A relay can confirm the limit without reporting the number of calls.
export function sessionLimitLabel(limit) {
  return Number.isSafeInteger(limit) ? '单会话 '+limit+' 次调用上限' : '单会话调用上限'
}
export function handoffDue({stats,mode,project}) {
  return !!stats?.force && (stats.calls>=stats.force || stats.contextDue || (!!relayHandoff(stats) && (mode || defaultMode(project))!=='chat'))
}
export function profileName(value) {
  return typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,200}$/.test(value)
}
export const effortText = Object.freeze({
  none: '关闭', minimal: '最低', low: '低', medium: '中', high: '高', xhigh: '极高',
  max: '最高', ultra: '超高', persistent: '持续'
})

export function providerNote({id,host}) {
  const domain = host?.replace(/^https?:\/\//, '')
  if (id === 'openai') return domain ? 'CLI 内置 · ' + domain : 'CLI 内置'
  return domain || '自定义 · ' + id
}

export function modelName(name) {
  return typeof name === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_./:+-]{0,119}$/.test(name)
    && !/^(sk-|bearer|ghp_|eyJ)/i.test(name)
}

export function relayUrl(value) {
  if (typeof value !== 'string' || value.length > 512 || !/^https?:\/\/[^\s\\@?#]+$/i.test(value)
    || /(?:sk-|bearer|api[_-]?key|token=|%)/i.test(value)) return null
  try {
    const url = new URL(value)
    if (url.protocol !== 'https:' && !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) return null
    if (url.username || url.password || !/^\/[a-zA-Z0-9_./~-]*$/.test(url.pathname)) return null
    return url
  } catch { return null }
}

// The stream reports one cumulative reply per turn. Each accepted steer
// records how much of that reply had appeared when the user sent it.
export function splitReply(text, steers) {
  const messages = []
  let start = 0
  for (const steer of steers) {
    // A running older service sends plain strings without positions.
    const input = typeof steer === 'string' ? {text:steer,offset:0} : steer
    const before = text.slice(start,input.offset).trimEnd()
    if (before) messages.push({role:'assistant',text:before,interim:true})
    messages.push({role:'user',text:input.text,steer:true,images:input.images})
    // A new assistant item normally follows the previous one with a blank
    // line. A separate bubble already supplies that spacing.
    start = input.offset + (text.startsWith('\n\n',input.offset) ? 2 : 0)
  }
  return {messages,text:text.slice(start)}
}
