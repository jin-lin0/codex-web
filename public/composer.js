import { $, el, icon, avatar, profileOption } from './render.js'
import { strength, optionScope } from './settings.js'
import { api } from './api.js'
import { modelPicker, resetModelLists } from './models.js'
import { setupAttachments } from './attachments.js'
import { startPreferences } from './storage.js'
import { effortText, modelName, limits, providerNote, defaultMode, handoffDue, permissionModes, isElevatedMode } from './rules.js'

const modeOptions = {
  chat: ['chat','不使用文件和终端工具'],
  workspace: ['folder','读写项目、执行命令'],
  ask: ['shield','额外目录需授权'],
  enhanced: ['search','自动读写主目录、执行命令和联网'],
  full: ['alert','可联网、读写和删除敏感文件，命令无需审批']
}

// iOS moves the visual viewport above the keyboard. Android can resize the
// layout viewport instead. Keep the scrolling transcript between the header
// and the composer in both cases, without interfering with pinch zoom.
function mobileInput(box, resize) {
  const shell=$('shell'), toggle=$('mobileTools'), viewport=window.visualViewport
  const narrow=matchMedia('(max-width:780px), (pointer:coarse) and (max-width:1024px)')
  let frame, timer, direct=false, initialHeight=0, initialWidth=0
  function tools(show) {
    if (show===shell.classList.contains('tools-open')) return
    shell.classList.toggle('tools-open',show)
    toggle.setAttribute('aria-expanded',String(show))
    toggle.title=show?'收起工具':'展开工具'
    toggle.setAttribute('aria-label',toggle.title)
  }
  function update() {
    const height=viewport?.height || innerHeight
    // A rotated phone also loses height, even with its keyboard closed.
    if (initialWidth!==innerWidth) { initialWidth=innerWidth; initialHeight=innerHeight }
    const compact=narrow.matches && document.activeElement===box &&
      (direct || Math.max(initialHeight,innerHeight)-height>90)
    if (!narrow.matches) tools(false)
    const changed=compact!==shell.classList.contains('typing')
    shell.classList.toggle('typing',compact)
    if (compact && (!viewport || Math.abs(viewport.scale-1)<.02)) {
      shell.style.setProperty('--visible-height',height+'px')
      shell.style.setProperty('--visible-top',(viewport?.offsetTop || 0)+'px')
    } else {
      shell.style.removeProperty('--visible-height')
      shell.style.removeProperty('--visible-top')
    }
    if (changed) resize()
  }
  function schedule() {
    cancelAnimationFrame(frame)
    frame=requestAnimationFrame(update)
  }
  box.addEventListener('pointerdown',()=>{direct=narrow.matches; tools(false); schedule()})
  box.addEventListener('focus',()=>{
    clearTimeout(timer)
    initialHeight=innerHeight
    initialWidth=innerWidth
    schedule()
  })
  box.addEventListener('blur',()=>{
    direct=false
    timer=setTimeout(schedule,120)
  })
  for (const id of ['mobileTools','compactPermission','send','steer','enqueue']) {
    $(id).addEventListener('mousedown',e=>{
      if (shell.classList.contains('typing')) e.preventDefault()
    })
  }
  toggle.onclick=()=>{
    tools(!shell.classList.contains('tools-open'))
    if (shell.classList.contains('typing')) box.focus({preventScroll:true})
    resize()
  }
  document.addEventListener('pointerdown',event=>{
    if (shell.classList.contains('tools-open') && !event.target.closest('#composer')) tools(false)
  })
  box.addEventListener('input',()=>tools(false))
  $('composer').addEventListener('submit',()=>tools(false))
  $('compactPermission').onclick=()=>{ tools(true); box.focus({preventScroll:true}); resize() }
  window.addEventListener('resize',schedule)
  viewport?.addEventListener('resize',schedule)
  viewport?.addEventListener('scroll',schedule)
  return ()=>tools(false)
}

export function setupComposer({ submit, follow, chooseProfile, refresh, changeOptions, changeMode, chooseProject, toast, templates }) {
  const box = $('prompt')
  box.maxLength = limits.prompt
  let chat, busy, available, menu, activeJob
  let target, loading, defaultsReady, applying = false, defaults = {}
  const attachments=setupAttachments({updateSend,resize,toast})
  const closeTools=mobileInput(box,resize)
  const persistOptions = $('persistOptions')
  const goal=$('goal')
  const goalLimit=$('goalLimit')
  const persistent=$('goalPersistent')
  function showGoal(mode) {
    const enabled=!!chat.goalLimit && !busy && mode!=='chat'
    goal.hidden=mode==='chat' || busy
    goal.setAttribute('aria-pressed',String(enabled))
    persistent.disabled=goalLimit.disabled=$('goalOptions').hidden=!enabled
    if (enabled) {
      goalLimit.value=chat.goalLimit
      persistent.checked=!!chat.goalPersistent
    }
  }
  goal.onclick=()=>{
    if (busy) return
    const defaults=startPreferences()
    chat.goalLimit=chat.goalLimit ? undefined : defaults.limit
    chat.goalPersistent=!!chat.goalLimit && defaults.persistent
    showGoal(chat.mode || defaultMode(chat.project))
    box.focus()
  }
  persistent.onchange=()=>{ chat.goalPersistent=persistent.checked }
  goalLimit.oninput=()=>{ if (goalLimit.validity.valid) chat.goalLimit=goalLimit.valueAsNumber }
  goalLimit.onkeydown=e=>{ if (e.key==='Enter') { e.preventDefault(); if (goalLimit.reportValidity()) box.focus() } }
  const models = modelPicker('model', {
    request: () => ({ profile: chat.profile, provider: defaults.connection?.id,
      route: defaults.connection?.route, version: defaults.version }), change: () => {}, resize: placeMenu
  })

  function insertTemplate(prompt) {
    const text=prompt+'\n'+box.value
    if (text.length>box.maxLength) return toast('模板和草稿合计超过了输入上限。')
    closeMenus()
    setText(text)
    box.focus()
    box.setSelectionRange(text.length,text.length)
  }
  $('useTemplate').onclick=()=>{
    templates.choices(chat,insertTemplate)
    if (toggleMenu('useTemplate','templateMenu')) {
      const first=$('templateChoices').firstElementChild || $('editFromMenu')
      first.focus({preventScroll:true})
    }
  }

  function resize() {
    box.style.height = 'auto'
    box.style.height = box.scrollHeight + 'px'
  }
  function updateSend() {
    const empty=!box.value.trim()
    const count=chat?.draftImages?.length || 0
    const blocked=!!chat?.preparing || count>limits.images || (empty && !count)
    $('draftTemplate').hidden=empty
    $('send').disabled = busy ? !!activeJob.stopping : applying || !available || blocked
    $('steer').disabled = blocked || !activeJob?.started || activeJob.sending || activeJob.stopping
    $('enqueue').disabled = blocked || !activeJob?.request.runId || activeJob.sending || activeJob.stopping
  }
  function setText(value) {
    attachments.hide()
    box.value = value
    resize()
    updateSend()
  }
  function closeMenus() {
    attachments.hide()
    if (!menu) return
    if (menu.panel === $('preferences')) models.cancel()
    menu.panel.hidden = true
    menu.toggle.setAttribute('aria-expanded', 'false')
    menu = null
  }
  function placeMenu() {
    if (!menu) return
    const { panel, toggle } = menu
    const rect = toggle.getBoundingClientRect()
    const anchor = toggle===$('picker') || toggle===$('tune') ? rect.right-panel.offsetWidth : rect.left
    const left = Math.max(10, Math.min(anchor, innerWidth - panel.offsetWidth - 10))
    const top = window.visualViewport?.offsetTop || 0
    const above = rect.top - top - 20
    const below = top + (window.visualViewport?.height || innerHeight) - rect.bottom - 20
    const down = above < 370 && below > above
    panel.style.left = left + 'px'
    panel.style.maxHeight = Math.min(400, Math.max(110, down ? below : above)) + 'px'
    panel.style.top = (down ? rect.bottom + 7 : Math.max(top + 8, rect.top - panel.offsetHeight - 7)) + 'px'
  }
  function toggleMenu(id, panelId) {
    const toggle = $(id)
    const panel = $(panelId)
    const show = panel.hidden
    closeMenus()
    if (show) {
      menu = { toggle, panel }
      panel.hidden = false
      toggle.setAttribute('aria-expanded', 'true')
      placeMenu()
    }
    return show
  }

  function modelTitle() {
    const model = chat.model || defaults.model
    const effort = chat.effort || defaults.effort
    const label = [model, effortText[effort], (chat.model || chat.effort) && '临时'].filter(Boolean).join(' · ')
    $('tune').disabled = busy || !target || !!loading || applying
    $('mode').disabled = busy || applying
    if (confirm.open) updateConfirmation()
    $('tune').querySelector('span').textContent = label || (loading ? '读取模型…' : '模型设置')
    $('tune').title = label || defaults.error || '模型和推理强度'
  }
  function reloadDefaults(force = false) {
    defaultsReady=loadDefaults(force)
    return defaultsReady
  }
  async function loadDefaults(force) {
    loading?.abort()
    defaults = {}
    box.maxLength = limits.prompt
    if (!target) { loading = null; modelTitle(); return }
    const pending = new AbortController()
    loading = pending
    modelTitle()
    try {
      const policyRequest = api('policy',{profile:target.profile},pending.signal).then(r=>r.policy).catch(()=>null)
      const result = target.projectId ? await api('defaults', target, pending.signal)
        : await api('settings', {profile:target.profile, refresh:force}, pending.signal)
      const policy = await policyRequest
      if (loading === pending) {
        box.maxLength = policy?.promptLimit || limits.prompt
        if (policy?.workspaceOnly && !busy && (chat.mode==='ask' || isElevatedMode(chat.mode))) {
          if (confirm.open) confirm.close()
          changeMode(undefined)
          toast('此配置仅允许工作区模式和仅聊天。')
        }
        const { model, effort, writable, version, provider, providers } = result
        defaults = { model, effort, writable, version, policy, connection: result.connection || providers?.find(p=>p.id === provider) }
      }
    } catch (error) {
      if (loading === pending) defaults = { error: error.message, code: error.code }
    } finally {
      if (loading === pending) { loading = null; modelTitle() }
    }
  }
  function scopeHint() {
    $('optionsHint').textContent = defaults.error || (defaults.writable === false
      ? '此配置只读。' : '')
    $('applyOptions').textContent = persistOptions.checked ? '保存并应用' : '应用到当前对话'
    placeMenu()
  }
  persistOptions.onchange = scopeHint
  $('refresh').onclick = async () => {
    resetModelLists()
    await refresh()
    reloadDefaults(true)
    if (menu?.panel === $('choices')) {
      $('refresh').focus({ preventScroll: true })
      $('profileHint').hidden = false
      if ($('profileList').childElementCount) $('profileHint').textContent = '已刷新配置列表'
      placeMenu()
    }
  }
  $('picker').onclick = () => {
    $('profileFilter').value=''
    filterProfiles()
    if (!toggleMenu('picker', 'choices')) return
    const list = $('profileList')
    const selected = list.querySelector('.selected') || list.firstElementChild || $('refresh')
    selected.focus()
  }
  function filterProfiles() {
    const text=$('profileFilter').value.trim().toLowerCase()
    for (const item of $('profileList').children) item.hidden=!!text && !item.title.toLowerCase().includes(text)
    if ($('profileList').childElementCount) {
      const none=!$('profileList').querySelector('.option:not([hidden])')
      $('profileHint').hidden=!none
      if (none) $('profileHint').textContent='没有匹配的配置'
    }
    placeMenu()
  }
  $('profileFilter').oninput=filterProfiles
  $('profileFilter').onkeydown=e=>{
    if (e.key==='Enter' && !e.isComposing && e.keyCode!==229) {
      e.preventDefault()
      $('profileList').querySelector('.option:not([hidden])')?.click()
    }
  }
  function navigateMenu(e) {
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) return
    if (e.target===$('profileFilter') && ['Home','End'].includes(e.key)) return
    const list=e.currentTarget===$('choices')?'profileList':e.currentTarget===$('templateMenu')?'templateChoices':'modeList'
    const items = [...$(list).children].filter(item=>!item.hidden && !item.disabled)
    if (!items.length) return
    e.preventDefault()
    const at = items.indexOf(document.activeElement)
    if (e.key === 'Home') items[0].focus()
    else if (e.key === 'End') items.at(-1).focus()
    else if (e.key === 'ArrowDown') items[(at + 1) % items.length].focus()
    else items[at <= 0 ? items.length - 1 : at - 1].focus()
  }
  $('choices').onkeydown = $('modePanel').onkeydown = $('templateMenu').onkeydown = navigateMenu
  const confirm = $('confirmEnhanced')
  const allow = $('allowEnhanced')
  const retry = $('retryEnhanced')
  $('cancelEnhanced').onclick = () => confirm.close()
  retry.onclick = () => {
    if (defaults.code === 'projectExpired') {
      confirm.close()
      return chooseProject()
    }
    reloadDefaults(true)
  }
  function updateConfirmation() {
    const provider = defaults.connection
    const ready = !!provider?.route && available && !busy && !loading && !defaults.policy?.workspaceOnly
    let protection='命中敏感文件规则时自动拒绝。'
    if (!defaults.policy?.sensitiveFiles) protection='当前服务尚未加载敏感文件策略。'
    else if (defaults.policy.sensitiveFiles==='ask' && chat.project) {
      const switching=chat.handoff || handoffDue(chat)
      protection=chat.native && !chat.sensitiveTool && !switching
        ? '当前线程仍会直接拒绝敏感文件。交接到新线程后启用逐次审批。'
        : '项目敏感文件逐次审批，账号凭证保持隔离。'
    }
    $('enhancedProtection').textContent=loading ? '' : protection
    $('enhancedTarget').textContent = loading ? '正在核对服务商…'
      : ready ? [chat.profile, provider.name, providerNote(provider)].join(' · ')
        : defaults.policy?.workspaceOnly ? '此配置仅允许工作区模式和仅聊天。' : defaults.error || '无法核对服务商，请检查当前配置。'
    retry.hidden = !!loading || ready
    retry.textContent = defaults.code === 'projectExpired' ? '重新选择目录' : '重新核对'
    allow.disabled = !ready
    allow.hidden = !loading && !ready
  }
  function selectMode(mode) {
    closeMenus()
    if (busy || applying) return
    if (mode === 'workspace' && !chat.project) return chooseProject('workspace')
    if (mode==='enhanced') return confirmEnhanced()
    changeMode(mode)
  }
  // Pin the provider before the first full-access send, without a second prompt.
  async function bindFullRoute(send) {
    const owner=chat, scope=target, draft=box.value, images=chat.draftImages
    if (!defaults.connection?.route) await (loading ? defaultsReady : reloadDefaults(true))
    if (owner!==chat || scope!==target || chat.mode!=='full' || busy || applying || loading ||
        !available || draft!==box.value || images!==chat.draftImages || chat.preparing) return
    if (defaults.policy?.workspaceOnly) return toast('此配置仅允许工作区模式和仅聊天。')
    if (defaults.code==='projectExpired') return chooseProject()
    if (!defaults.connection?.route) return toast(defaults.error || '无法核对服务商，请检查当前配置。')
    chat.confirmation={mode:'full',route:defaults.connection.route}
    return send()
  }
  function confirmEnhanced(onConfirmed) {
    if (busy || applying || confirm.open) return
    if (!target) return $('picker').click()
    if (!available) return chooseProject()
    const owner = chat
    const profile = chat.profile
    allow.textContent = onConfirmed ? '确认并发送' : '启用增强访问'
    // A failed lookup must not leave the dialog stuck on a stale error.
    if (!loading && !defaults.connection?.route) reloadDefaults(true)
    updateConfirmation()
    allow.onclick = () => {
      if (owner !== chat || profile !== chat.profile || busy || !available || loading || !defaults.connection?.route) return
      confirm.close()
      changeMode('enhanced', defaults.connection.route)
      onConfirmed?.()
    }
    confirm.showModal()
    $('cancelEnhanced').focus()
  }
  $('mode').onclick = () => {
    renderMode(chat.mode || defaultMode(chat.project))
    if (!toggleMenu('mode','modePanel')) return
    $('modeList').querySelector('[aria-checked=true]').focus({preventScroll:true})
  }
  function renderMode(mode) {
    const control = $('mode')
    const indicator = $('compactPermission')
    indicator.hidden = !isElevatedMode(mode)
    if (!indicator.hidden) {
      indicator.dataset.mode=mode
      indicator.title=permissionModes[mode]+' · 展开工具查看权限'
      indicator.setAttribute('aria-label',indicator.title)
      indicator.replaceChildren(icon(mode==='full'?'alert':'shield'))
    }
    control.dataset.mode = mode
    control.title = '权限模式 · ' + permissionModes[mode]
    control.setAttribute('aria-label',control.title)
    control.replaceChildren(icon(modeOptions[mode][0]),el('span','',permissionModes[mode]),icon('chevron'))
    $('modeList').replaceChildren(...Object.entries(modeOptions).map(([key,[glyph,hint]]) => {
      const option = el('button','mode-option')
      option.type = 'button'
      option.dataset.mode = key
      option.disabled = !!defaults.policy?.workspaceOnly && !['workspace','chat'].includes(key)
      option.setAttribute('role','menuitemradio')
      option.setAttribute('aria-checked',String(mode === key))
      option.tabIndex = mode === key ? 0 : -1
      const text = el('span','',permissionModes[key])
      text.append(el('small','',hint))
      option.append(icon(glyph),text)
      if (mode === key) option.append(icon('check'))
      option.onclick = () => selectMode(key)
      return option
    }))
  }
  $('tune').onclick = () => {
    if (!toggleMenu('tune', 'preferences')) return
    $('modelTitle').textContent = chat.messages.length ? '下一轮模型' : '对话模型'
    $('modelConnection').textContent = defaults.connection ? providerNote(defaults.connection) : ''
    models.reset(chat.model || defaults.model || '')
    models.load()
    strength($('effort'), chat.effort || defaults.effort || '')
    persistOptions.disabled = !defaults.writable
    persistOptions.checked = !!defaults.writable && optionScope() === 'profile'
    $('resetOptions').hidden = !(chat.model || chat.effort)
    scopeHint()
    models.focus()
  }
  $('project').onclick = () => { closeMenus(); chooseProject() }
  $('applyOptions').onclick = async () => {
    if (applying || !target) return
    const model = $('model').value.trim()
    if (!modelName(model)) return toast('请选择模型或输入有效的模型 ID。')
    const effort = $('effort').value
    const owner = chat
    const { profile, project } = owner
    const initialTarget = target
    const changes = {}
    if (model !== defaults.model) changes.model = model
    if (effort && effort !== defaults.effort) changes.effort = effort
    const save = persistOptions.checked && Object.keys(changes).length > 0
    try {
      if (save) {
        applying = true
        updateSend()
        modelTitle()
        $('preferences').inert = true
        const result = await api('save', { profile, changes, version:defaults.version })
        if (profile === chat.profile) await reloadDefaults()
        // A project can override the profile. Keep explicit choices for this
        // conversation only when the freshly resolved defaults differ.
        const sameTarget = target === initialTarget
        if (!sameTarget || defaults.model === changes.model) delete changes.model
        if (!sameTarget || defaults.effort === changes.effort) delete changes.effort
        if (sameTarget && defaults.error) toast('已保存，暂时无法重新读取配置。当前对话使用所选值。')
        else if (Object.keys(changes).length) toast('已写入 CLI，但有更高优先级的设置。当前对话临时使用所选值。')
        else toast(result.overridden ? '已保存，部分设置被覆盖。' : '已保存到 '+profile)
      }
      if (owner.profile !== profile || owner.project !== project) return
      if (owner === chat) closeMenus()
      changeOptions(owner, changes.model || '', changes.effort || '')
      if (owner === chat) box.focus()
    } catch (error) {
      if (error.code === 'staleConfig') {
        if (owner === chat) closeMenus()
        await reloadDefaults(true)
      }
      toast(error.message)
    }
    finally {
      applying = false
      updateSend()
      $('preferences').inert = false
      modelTitle()
    }
  }
  $('resetOptions').onclick = () => {
    closeMenus()
    changeOptions(chat, '', '')
    box.focus()
  }
  $('model').onkeydown = e => {
    if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); $('applyOptions').click() }
  }
  $('composer').onsubmit = e => {
    e.preventDefault()
    if (!menu && !applying) submit()
  }
  box.oninput = () => { resize(); updateSend() }
  box.onkeydown = e => {
    if (attachments.keydown(e)) return
    if (busy && !e.shiftKey && !e.isComposing && e.keyCode!==229 && (box.value.trim() || chat.draftImages?.length) && !menu
      && (e.key==='Enter' || e.key==='Tab' && !activeJob.teamRole)) {
      e.preventDefault()
      return follow(e.key==='Enter'?'steer':'queue')
    }
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229 && !busy && !applying) {
      e.preventDefault()
      submit()
    }
  }
  document.addEventListener('pointerdown', e => {
    if (!e.target.closest('.popover,#picker,#tune,#mode,#useTemplate,#mentionFile')) closeMenus()
  })
  document.addEventListener('keydown', e => {
    if (e.key === 'Escape' && menu) {
      menu.toggle.focus()
      closeMenus()
    }
  })
  document.addEventListener('focusin', e => {
    if (!e.target.closest('.popover,#picker,#tune,#mode,#useTemplate,#mentionFile')) closeMenus()
  })
  window.addEventListener('resize', () => { resize(); placeMenu() })
  window.visualViewport?.addEventListener('resize', placeMenu)
  window.visualViewport?.addEventListener('scroll', placeMenu)
  $('conversation').addEventListener('scroll', placeMenu)

  return {
    closeMenus, setText, reloadDefaults, bindFullRoute, confirmEnhanced, updateSend, showImages:attachments.showImages,
    get text() { return box.value },
    focus: () => box.focus(),
    render(current, profiles, projects, job) {
      if (chat!==current || busy!==!!job) closeTools()
      chat = current
      activeJob = job
      busy = !!job
      $('followup').hidden = !busy
      $('enqueue').hidden=!!job?.teamRole
      const valid = profiles.includes(chat.profile)
      const linked = projects.has(chat.project)
      // A new draft may reuse the previous profile's already loaded policy.
      if (!busy && target?.profile===chat.profile && defaults.policy?.workspaceOnly && (chat.mode==='ask' || isElevatedMode(chat.mode))) {
        chat.mode=undefined
        chat.confirmation=undefined
      }
      const mode = chat.mode || defaultMode(chat.project)
      showGoal(mode)
      renderMode(mode)
      templates.render(chat,insertTemplate)
      $('useTemplate').hidden = !chat.messages.length
      available = valid && linked
      $('send').classList.toggle('stop', busy)
      $('send').replaceChildren(icon(busy ? 'stop' : 'up'))
      $('send').title = busy ? '停止生成' : '发送 (Enter)'
      $('send').setAttribute('aria-label', busy ? '停止生成' : '发送')
      const projectId = linked && mode !== 'chat' ? chat.project?.id : undefined
      attachments.render(chat,projectId ? chat.project : null)
      if (target?.profile !== (valid ? chat.profile : undefined) || target?.projectId !== projectId) {
        target = valid ? { profile:chat.profile, projectId } : null
        reloadDefaults()
      } else modelTitle()
      $('project').classList.toggle('linked', !!chat.project)
      $('project').disabled = busy
      $('project').classList.toggle('missing', !linked)
      const more = chat.project?.extra?.length || 0
      $('project').querySelector('span').textContent = linked ? chat.project
        ? (projects.match(chat.project)?.name || chat.project.name) + (more ? ' +' + more : '') : '工作目录' : '重新选择 · ' + chat.project.name
      $('project').title = projects.path(chat.project) || '选择工作目录'
      $('choicesTitle').textContent = chat.messages.length ? '切换配置会新建对话' : '切换配置'
      $('profileFilterRow').hidden = profiles.length<6
      $('profileHint').hidden = valid
      $('profileHint').textContent = profiles.length ? '原配置不可用，请选择其他配置。' : '没有可用配置，请刷新重试。'
      $('profileList').replaceChildren(...profiles.map(name => profileOption(name, profiles, chat.profile === name, chooseProfile)))
      if (menu?.panel===$('choices')) filterProfiles()
      const picker = $('picker')
      picker.title = chat.profile ? '切换 CLI 配置 · ' + chat.profile : '选择或刷新 CLI 配置'
      picker.setAttribute('aria-label', picker.title)
      picker.classList.toggle('missing', !valid)
      picker.replaceChildren()
      if (chat.profile) picker.append(avatar(chat.profile, profiles))
      picker.append(el('span', '', chat.profile || '选择配置'), icon('chevron'))
      box.placeholder = busy ? (job.teamRole?'补充当前任务…':'补充或排队…') : !valid ? '请先选择可用的 CLI 配置' : !linked ? '请重新选择原项目目录…'
        : mode==='workspace' && !chat.project ? '请先选择工作目录，或切换权限模式…'
        : chat.messages.length ? (projectId ? '追问或 @ 文件…' : '继续提问…')
          : projectId ? '描述任务，按 @ 引用项目文件…'
          : mode === 'chat' ? '输入问题，或粘贴代码、图片…' : '描述任务…'
      updateSend()
      resize()
      placeMenu()
    }
  }
}
