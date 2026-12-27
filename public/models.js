import { api } from './api.js'
import { $ } from './render.js'
import { focusChoice } from './choices.js'

// Only list results for already saved connections enter this per-page cache.
const recent = new Map()
export function resetModelLists() { recent.clear() }

// Both settings and temporary conversation overrides use the same picker.
// A response belongs only to the provider and form state that requested it.
export function modelPicker(id, { request, change, resize = () => {} }) {
  const input = $(id)
  const list = $(id + 'List')
  const refresh = $(id + 'Refresh')
  const toggle = $(id + 'Toggle')
  const status = $(id + 'Status')
  const label = list.closest('.model-field').querySelector('label')
  let controller, choices = [], allowed = true

  function options() {
    const value = input.value.trim()
    const items = choices.map(name => new Option(name, name))
    if (value && !choices.includes(value)) items.unshift(new Option(value + ' · 当前值', value))
    if (!value) {
      const empty = new Option('选择模型', '')
      empty.disabled = true
      items.unshift(empty)
    }
    list.replaceChildren(...items)
    list.value = value
  }
  function manual(enabled, focus = false) {
    input.hidden = !enabled
    list.hidden = enabled
    label.htmlFor = enabled ? input.id : list.id + 'Button'
    toggle.textContent = enabled ? '从列表选择' : '手动输入'
    if (!enabled) options()
    resize()
    if (focus) enabled ? input.focus() : focusChoice(list)
  }
  function allowRefresh(value) {
    allowed = value
    refresh.disabled = !allowed || !!controller
  }
  function cancel() {
    controller?.abort()
    controller = null
    refresh.disabled = !allowed
  }
  function reset(value, hint = '') {
    cancel()
    choices = []
    input.value = value
    status.textContent = hint
    manual(false)
  }
  async function load(force = false) {
    cancel()
    const body = request()
    if (!body) return
    const pending = new AbortController()
    controller = pending
    refresh.disabled = true
    status.textContent = '正在获取模型…'
    resize()
    try {
      const key = !body.preview && body.provider && JSON.stringify([body.profile,body.provider,body.route,body.version])
      const cached = key && recent.get(key)
      const {route, version, ...params} = body
      const result = !force && cached && cached.until > Date.now()
        ? cached.result : await api('models', params, pending.signal)
      if (pending !== controller) return
      const { models, source, warning } = result
      if (result !== cached?.result && key && !warning) {
        if (recent.size >= 24) recent.delete(recent.keys().next().value)
        recent.set(key,{result,until:Date.now()+30000})
      }
      choices = models
      options()
      const origin = source === 'gateway' ? '服务商' : 'Codex CLI 候选'
      status.textContent = [warning, origin + ' · ' + models.length + ' 个模型'].filter(Boolean).join(' ')
    } catch (error) {
      if (pending !== controller) return
      status.textContent = error.message
    } finally {
      if (pending === controller) {
        cancel()
        resize()
      }
    }
  }
  toggle.onclick = () => manual(input.hidden, true)
  input.oninput = change
  list.onchange = () => { input.value = list.value; change() }
  refresh.onclick = () => load(true)
  return { cancel, reset, load, allowRefresh, focus: () => input.hidden ? focusChoice(list) : input.focus() }
}
