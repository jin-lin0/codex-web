import { $, el, icon, button } from './render.js'
import { api } from './api.js'

export function workspaceKey(project) {
  return project?.id && [project.id,...(project.extra || []).map(p=>p.id)].join(',')
}

export function setupProjects({select,create,refresh,confirmAction,toast}) {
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
  let request, focused, original, editing, purpose, requestedMode
  let workspaces = [], version = ''
  const remember = $('rememberProject')
  const name = $('projectName')
  const ref = dirs => ({...dirs[0],extra:dirs.slice(1)})
  function match(project) {
    const key=workspaceKey(project)
    return key && workspaces.find(item=>item.signature===key)
  }
  function receive(result) {
    paths.clear()
    for (const project of result.projects) paths.set(project.id,project)
    browse.hidden = !result.browse
    version = result.version
    workspaces = result.workspaces.map(item=>({...item,project:ref(item.dirs),signature:workspaceKey(ref(item.dirs))}))
  }
  async function load() {
    receive(await api('projects'))
  }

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
    name.placeholder = $('rootName').textContent || '留空使用主目录名称'
    if (purpose!=='chat') {
      $('projectNote').textContent = editing?.missing ? '目录已变更，请重新确认。' : ''
      return
    }
    const switching = original?.messages.length && paths.get(original.project?.id)?.path !== input.value.trim()
    $('projectNote').textContent = !has(original?.project)
      ? '请重新确认失效的目录。'
      : switching ? '切换主目录将新建对话。' : ''
  }
  function pending(value) {
    for (const node of dialog.querySelectorAll('#projectForm button,input,#noProject,#removeProject')) node.disabled = value
    update()
  }
  function showRecent() {
    recent.replaceChildren()
    const choices = [...paths.values()].reverse().filter(p=>!fields().some(f=>f.value===p.path)).slice(0,5)
    if (choices.length) recent.append(el('span','recent-label','最近使用'))
    for (const project of choices) {
      const b = el('button')
      b.type = 'button'
      b.title = '使用 ' + project.path
      const duplicate=choices.some(p=>p!==project && p.name===project.name)
      b.append(icon('folder'), el('span', '', duplicate ? project.path.split('/').slice(-2).join('/') : project.name))
      b.setAttribute('aria-label','使用 '+project.path)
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
        const { project } = await api('project', {preview:true}, controller.signal)
        if (!project || controller.signal.aborted) return
        target.value = project.path
        focused = target
        showRecent()
        return
      }
      const result = await api('workspace',{
        action:purpose==='chat' && !remember.checked ? 'use' : 'save',
        version,key:editing?.key,name:purpose==='chat'?undefined:name.value.trim(),
        paths:fields().map(field=>field.value.trim())
      },controller.signal)
      if (controller.signal.aborted) return
      receive(result)
      const project=ref(result.dirs)
      dialog.close()
      if (purpose==='chat') select(project,requestedMode)
      else if (purpose==='edit') {
        refresh()
        toast('项目已更新')
      } else create(project)
    } catch (e) {
      if (!controller.signal.aborted) {
        if (e.code==='projectChanged') {
          await load().then(refresh).catch(()=>{})
          dialog.close()
          toast(e.message)
          return
        }
        error(e.message)
      }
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
    field.value = project?.path || paths.get(project?.id)?.path || ''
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
    original = editing = null
    name.value = ''
    extra.replaceChildren()
    pending(false)
    error()
  }
  $('projectForm').onsubmit = e => { e.preventDefault(); resolve() }
  $('projectForm').oninput = () => { error(); update(); showRecent() }
  $('projectForm').addEventListener('focusin', e => {
    if (fields().includes(e.target)) focused = e.target
  })
  browse.onclick = () => resolve(input)
  $('addDir').onclick = () => { add().focus(); update(); showRecent() }
  $('noProject').onclick = () => { dialog.close(); select(null) }

  $('removeProject').onclick = () => {
    const item=editing
    confirmAction('移除项目','从侧栏移除「'+item.name+'」？本地文件、历史对话和当前打开的工作目录都会保留。',async()=>{
      receive(await api('workspace',{action:'remove',key:item.key,version}))
      dialog.close()
      refresh()
      toast('已从侧栏移除项目')
    },undefined,'移除')
  }

  function open(chat,item=null,mode) {
    request?.abort()
    request=null
    error()
    original=chat
    requestedMode=mode
    editing=item
    purpose=chat?'chat':item?'edit':'new'
    const project=item?.project || match(chat?.project)?.project || chat?.project
    const heading=chat?'工作目录':item?'编辑项目':'添加项目'
    $('projectHeadingText').textContent=heading
    $('projectNameRow').hidden=!!chat
    $('rememberRow').hidden=!chat
    $('removeProject').hidden=!item
    $('noProject').hidden=!chat?.project
    remember.checked=true
    name.value=item?.name || ''
    apply.textContent=chat?'确认':item?'保存':'添加项目'
    focused=input
    input.value=project?.path || paths.get(project?.id)?.path || ''
    extra.replaceChildren()
    for (const other of project?.extra || []) add(other)
    showRecent()
    pending(false)
    dialog.showModal()
    $('projectForm').scrollTop=0
    if (chat?.suggestRoot && project?.id && !input.value) {
      api('project',{preview:true,suggestion:project.id}).then(result=>{
        if (!result.project || !dialog.open || original!==chat || input.value) return
        input.value=result.project.path
        update()
        $('projectNote').textContent='已填入原主目录。'
        showRecent()
      }).catch(()=>{})
    }
    if (item && !item.missing) name.select()
    else input.select()
  }

  return {
    has, load, open, match,
    get groups() { return workspaces },
    invalidate(project) {
      if (!project) return
      for (const p of roots(project)) paths.delete(p.id)
      for (const item of workspaces) if (!has(item.project)) item.missing=true
    },
    path: project=>project && roots(project).map(p=>paths.get(p.id)?.path).join('\n'),
    async start(item) {
      try {
        await load()
        const latest=workspaces.find(w=>w.key===item.key)
        refresh()
        if (!latest) return toast('项目已移除。')
        if (latest.missing || latest.signature!==item.signature) return open(null,latest)
        create(latest.project)
      } catch (e) { toast(e.message) }
    }
  }
}
