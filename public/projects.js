import { $, el, icon, button } from './render.js'
import { api } from './api.js'

export function setupProjects(select) {
  const dialog = $('projectDialog')
  const input = $('projectPath')
  const browse = $('browseProject')
  const apply = $('useProject')
  const recent = $('recentProjects')
  const extra = $('additionalDirs')
  const paths = new Map()
  const fields = () => [input, ...extra.querySelectorAll('input')]
  const roots = project => [project, ...(project.extra || [])]
  const has = project => !project || roots(project).every(p => paths.has(p.id))
  let request, focused, original

  function error(text = '') {
    $('projectError').textContent = text
    $('projectError').hidden = !text
  }
  function update() {
    const dirs = fields()
    apply.disabled = !!request || dirs.some(field => !field.value.trim())
    $('addDir').disabled = !!request || dirs.length >= 16
    for (const [i,field] of dirs.entries()) {
      const heading = field.parentElement.previousElementSibling
      const value = field.value.trim()
      field.title = value
      if (i) heading.querySelector('label').textContent = '附加目录 ' + i
      heading.querySelector('span').textContent = value.split('/').filter(Boolean).at(-1) || ''
    }
    const switching = original?.messages.length && paths.get(original.project?.id)?.path !== input.value.trim()
    $('projectNote').textContent = !has(original?.project)
      ? '请重新选择失效的目录，或移除不再需要的附加目录。'
      : switching ? '更换主目录会新建对话，已有消息留在原对话。'
        : original?.messages.length ? '增删附加目录会保留当前对话。移除全部工作目录会新建对话。' : ''
  }
  function pending(value) {
    for (const node of $('projectForm').querySelectorAll('button,input')) node.disabled = value
    update()
  }
  function showRecent() {
    recent.replaceChildren()
    for (const project of [...paths.values()].reverse().slice(0, 5)) {
      if (fields().some(f => f.value === project.path)) continue
      const b = el('button')
      b.type = 'button'
      b.title = '使用 ' + project.path
      b.append(icon('clock'), el('span', '', project.path))
      b.onclick = () => { focused.value = project.path; focused.focus(); error(); update(); showRecent() }
      recent.append(b)
    }
  }
  async function resolve(target) {
    if (request) return
    error()
    const controller = new AbortController()
    request = controller
    pending(true)
    try {
      if (target) {
        const { project } = await api('project', {}, controller.signal)
        if (!project || controller.signal.aborted) return
        target.value = project.path
        focused = target
        showRecent()
        return
      }
      const dirs = []
      for (const field of fields()) {
        const { project } = await api('project', {path:field.value.trim()}, controller.signal)
        if (controller.signal.aborted) return
        if (dirs.some(p => p.id === project.id)) return error('目录已添加，请移除重复的路径。')
        dirs.push(project)
      }
      for (const project of dirs) {
        for (const [id, stored] of paths) if (stored.path === project.path) paths.delete(id)
        paths.set(project.id, project)
      }
      dialog.close()
      select({ ...dirs[0], extra:dirs.slice(1) })
    } catch (e) {
      if (!controller.signal.aborted) error(e.message)
    } finally {
      if (!controller.signal.aborted) {
        request = null
        pending(false)
        if (target) target.focus()
      }
    }
  }
  function add(project) {
    const heading = el('div','path-heading')
    const label = el('label')
    heading.append(label,el('span'))
    const row = el('div','path-row')
    const field = el('input')
    label.htmlFor = field.id = 'path-' + crypto.randomUUID()
    field.required = true
    field.maxLength = 4096
    field.autocomplete = 'off'
    field.spellcheck = false
    field.placeholder = project ? '重新选择 ' + project.name : '附加目录路径'
    field.setAttribute('aria-label', field.placeholder)
    field.value = paths.get(project?.id)?.path || ''
    const choose = button('folder', '浏览附加目录', () => resolve(field))
    choose.hidden = browse.hidden
    choose.className = 'outline'
    const remove = button('x', '移除附加目录', () => {
      heading.remove()
      row.remove()
      if (focused === field) focused = input
      error()
      update()
      showRecent()
      $('addDir').focus()
    })
    remove.className = 'icon-btn'
    row.append(field,choose,remove)
    extra.append(heading,row)
    return field
  }

  dialog.onclose = () => {
    // The close event is queued. A quick retry may already have reopened
    // the picker with a new selection by the time it arrives.
    if (dialog.open) return
    request?.abort()
    request = null
    input.value = ''
    original = null
    extra.replaceChildren()
    pending(false)
    error()
  }
  $('projectForm').onsubmit = e => { e.preventDefault(); resolve() }
  $('projectForm').oninput = () => { error(); update() }
  $('projectForm').onfocusin = e => { if (e.target.tagName === 'INPUT') focused = e.target }
  browse.onclick = () => resolve(input)
  $('addDir').onclick = () => { add().focus(); update(); showRecent() }
  $('noProject').onclick = () => { dialog.close(); select(null) }

  return {
    has,
    invalidate: project => roots(project).forEach(p => paths.delete(p.id)),
    path: project => project && roots(project).map(p => paths.get(p.id)?.path).join('\n'),
    async load() {
      const result = await api('projects')
      for (const project of result.projects) paths.set(project.id, project)
      browse.hidden = !result.browse
    },
    open(chat) {
      request?.abort()
      request = null
      error()
      original = chat
      focused = input
      input.value = paths.get(chat.project?.id)?.path || ''
      extra.replaceChildren()
      for (const project of chat.project?.extra || []) add(project)
      $('noProject').hidden = !chat.project
      showRecent()
      pending(false)
      dialog.showModal()
      input.select()
    }
  }
}
