import { $, el, icon, avatar, profileOption } from './render.js'
import { strength, optionScope } from './settings.js'
import { api } from './api.js'
import { modelPicker, resetModelLists } from './models.js'
import { effortText, modelName, limits, providerNote, defaultMode, permissionModes } from './rules.js'

const modeOptions = {
  chat: ['chat','只用文字交流，关闭文件和终端工具'],
  workspace: ['folder','在选定目录中读写文件、运行命令'],
  ask: ['shield','访问工作区外的文件时向你申请权限'],
  enhanced: ['search','可搜索用户目录，工作区外写入需审批']
}

const prompts = [
  ['code', '解释代码', '请解释下面这段代码，说明它的作用、主要步骤和边界情况。'],
  ['bug', '排查报错', '请帮我定位下面的报错，给出排查步骤和最小修复方案。'],
  ['compare', '比较方案', '请从实现成本、性能和可维护性三个方面比较以下方案。'],
  ['list', '整理要点', '请把以下内容整理成简明的要点，并列出下一步行动。']
]
const projectPrompts = [
  ['folder', '了解项目', '请梳理项目的目录结构、技术栈和主要入口，说明如何在本地启动。只读分析，不修改文件。'],
  ['compare', '审查改动', '请审查当前项目尚未提交的改动，按影响程度列出问题、文件位置和建议。先不要修改文件。'],
  ['terminal', '运行测试', '请根据项目文档和已有脚本运行相关测试，汇总结果并分析失败原因。不要安装依赖或修改代码。'],
  ['list', '补充测试', '请参考项目现有的测试风格，为下面的功能补充边界测试并运行验证。']
]
const filePrompts = [
  ['search', '查找文件', '请根据下面的线索查找文件，先列出匹配的路径和修改时间，不要改动文件。'],
  ['folder', '定位项目', '请帮我找到这个项目的根目录，并说明你是如何确认的。'],
  ['compare', '比较文件', '请比较以下文件，概括主要差异，不要修改原文件。'],
  ['list', '整理目录', '请查看下面的目录，给出整理建议，先不要移动或删除文件。']
]

export function setupComposer({ submit, follow, chooseProfile, refresh, changeOptions, changeMode, chooseProject, toast }) {
  const box = $('prompt')
  box.maxLength = limits.prompt
  let chat, busy, available, menu, suggestions
  let target, loading, applying = false, defaults = {}
  const persistOptions = $('persistOptions')
  const models = modelPicker('model', {
    request: () => ({ profile: chat.profile, provider: defaults.connection?.id,
      route: defaults.connection?.route, version: defaults.version }), change: () => {}, resize: placeMenu
  })

  function suggest(mode) {
    const next = mode === 'chat' ? prompts : chat.project ? projectPrompts : filePrompts
    if (suggestions === next) return
    suggestions = next
    $('greeting').textContent = next === prompts ? '今天想问点什么？'
      : next === projectPrompts ? '今天想改进什么？' : '想找什么文件？'
    $('suggestions').replaceChildren(...next.map(([glyph, label, prompt]) => {
      const b = el('button')
      b.type = 'button'
      b.title = prompt
      b.append(icon(glyph), label)
      b.onclick = () => {
        const text = prompt + '\n' + box.value
        if (text.length > box.maxLength) return toast('已达到输入长度上限。')
        setText(text)
        box.focus()
      }
      return b
    }))
  }

  function resize() {
    box.style.height = 'auto'
    box.style.height = box.scrollHeight + 'px'
  }
  function updateSend() {
    $('send').disabled = !busy && (applying || !available || !box.value.trim())
  }
  function setText(value) {
    box.value = value
    resize()
    updateSend()
  }
  function closeMenus() {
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
    const left = Math.max(10, Math.min(rect.left, innerWidth - panel.offsetWidth - 10))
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
  async function reloadDefaults(force = false) {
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
        if (policy?.workspaceOnly && !busy && ['ask','enhanced'].includes(chat.mode)) {
          changeMode(defaultMode(chat.project))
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
      ? '此配置只读，更改仅对当前对话生效。'
      : persistOptions.checked ? '同步到 ' + chat.profile + ' 的 config.toml'
        : '仅当前对话生效')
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
    if (!toggleMenu('picker', 'choices')) return
    const list = $('profileList')
    const selected = list.querySelector('.selected') || list.firstElementChild || $('refresh')
    selected.focus()
  }
  function navigateMenu(e) {
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) return
    const items = [...$(e.currentTarget === $('choices') ? 'profileList' : 'modeList').children]
    if (!items.length) return
    e.preventDefault()
    const at = items.indexOf(document.activeElement)
    if (e.key === 'Home') items[0].focus()
    else if (e.key === 'End') items.at(-1).focus()
    else if (e.key === 'ArrowDown') items[(at + 1) % items.length].focus()
    else items[at <= 0 ? items.length - 1 : at - 1].focus()
  }
  $('choices').onkeydown = $('modePanel').onkeydown = navigateMenu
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
    const ready = !!provider?.route && available && !busy && !loading
    $('enhancedTarget').textContent = loading ? '正在核对服务商…'
      : ready ? [chat.profile, provider.name, providerNote(provider)].join(' · ')
        : defaults.error || '无法核对服务商，请检查当前配置。'
    retry.hidden = !!loading || ready
    retry.textContent = defaults.code === 'projectExpired' ? '重新选择目录' : '重新核对'
    allow.hidden = allow.disabled = !ready
  }
  function selectMode(mode) {
    closeMenus()
    if (busy || applying) return
    if (mode === 'workspace' && !chat.project) return chooseProject()
    if (mode !== 'enhanced') return changeMode(mode)
    confirmEnhanced()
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
        else toast(result.overridden ? '已写入配置，部分默认值受更高优先级设置覆盖。' : '已保存到 ' + profile + ' 的 CLI 配置')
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
    if (busy && !e.shiftKey && !e.isComposing && e.keyCode!==229 && box.value.trim() && !menu
      && (e.key==='Enter' || e.key==='Tab')) {
      e.preventDefault()
      return follow(e.key==='Enter'?'steer':'queue')
    }
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229 && !busy && !applying) {
      e.preventDefault()
      submit()
    }
  }
  document.addEventListener('pointerdown', e => {
    if (!e.target.closest('.popover,#picker,#tune,#mode')) closeMenus()
  })
  document.addEventListener('keydown', e => {
    if (e.key === 'Escape' && menu) {
      menu.toggle.focus()
      closeMenus()
    }
  })
  document.addEventListener('focusin', e => {
    if (!e.target.closest('.popover,#picker,#tune,#mode')) closeMenus()
  })
  window.addEventListener('resize', () => { resize(); placeMenu() })
  window.visualViewport?.addEventListener('resize', placeMenu)
  window.visualViewport?.addEventListener('scroll', placeMenu)
  $('conversation').addEventListener('scroll', placeMenu)

  return {
    closeMenus, setText, reloadDefaults, confirmEnhanced,
    get text() { return box.value },
    focus: () => box.focus(),
    render(current, profiles, projects, running) {
      chat = current
      busy = running
      $('followup').hidden = !busy
      $('shortcuts').hidden = busy
      const valid = profiles.includes(chat.profile)
      const linked = projects.has(chat.project)
      const mode = chat.mode || defaultMode(chat.project)
      renderMode(mode)
      suggest(mode)
      available = valid && linked
      $('send').classList.toggle('stop', busy)
      $('send').replaceChildren(icon(busy ? 'stop' : 'up'))
      $('send').title = busy ? '停止生成' : '发送 (Enter)'
      $('send').setAttribute('aria-label', busy ? '停止生成' : '发送')
      const projectId = linked && mode !== 'chat' ? chat.project?.id : undefined
      if (target?.profile !== (valid ? chat.profile : undefined) || target?.projectId !== projectId) {
        target = valid ? { profile:chat.profile, projectId } : null
        reloadDefaults()
      } else modelTitle()
      $('project').classList.toggle('linked', !!chat.project)
      $('project').disabled = busy
      $('project').classList.toggle('missing', !linked)
      const more = chat.project?.extra?.length || 0
      $('project').querySelector('span').textContent = linked ? chat.project
        ? (projects.match(chat.project)?.name || chat.project.name) + (more ? ' +' + more : '') : '选择项目目录' : '重新选择 · ' + chat.project.name
      $('project').title = projects.path(chat.project) || '选择工作目录，启用文件编辑和终端命令'
      $('choicesTitle').textContent = chat.messages.length ? '切换 CLI 配置会新建对话' : '选择 CLI 配置'
      $('profileHint').hidden = valid
      $('profileHint').textContent = profiles.length ? '原配置不可用，请选择其他配置。' : '没有可用配置，请刷新重试。'
      $('profileList').replaceChildren(...profiles.map(name => profileOption(name, profiles, chat.profile === name, chooseProfile)))
      const picker = $('picker')
      picker.title = chat.profile ? '切换 CLI 配置 · ' + chat.profile : '选择或刷新 CLI 配置'
      picker.setAttribute('aria-label', picker.title)
      picker.classList.toggle('missing', !valid)
      picker.replaceChildren()
      if (chat.profile) picker.append(avatar(chat.profile, profiles))
      picker.append(el('span', '', chat.profile || '选择配置'), icon('chevron'))
      box.placeholder = busy ? 'Enter 立即补充，Tab 加入队列…' : !valid ? '请先选择可用的 CLI 配置' : !linked ? '请重新选择原项目目录…'
        : chat.messages.length ? '继续提问…' : mode === 'chat' ? '输入问题，或粘贴代码…'
          : chat.project ? '描述你想在这个项目里完成的任务…' : '描述任务，或告诉 Codex 要找什么文件…'
      $('modeHint').textContent = !linked ? '请重新确认工作目录' : mode === 'chat'
        ? '仅聊天 · 不访问本机文件或终端'
        : mode === 'workspace' ? (more ? (more + 1) + ' 个工作目录' : '工作区') + ' · 可编辑文件和运行命令'
          : mode === 'ask' ? '额外路径需审批 · 授权最多持续一轮'
            : chat.enhancedRoute ? '可读取用户目录 · 工作区外写入需审批' : '首次发送前确认增强访问'
      updateSend()
      resize()
      placeMenu()
    }
  }
}
