import { api,hasWorkspace } from './api.js'
import { effortText, modelName, profileName, relayUrl, providerNote, permissionModes } from './rules.js'
import { modelPicker, resetModelLists } from './models.js'
import { syncChoice } from './choices.js'
import { $, copyButton, el } from './render.js'
import { pref, saveView, viewPreferences, startPreferences, saveStartPreferences, themeChoice } from './storage.js'
import { setTheme } from './sidebar.js'
import { setupIterationPanel } from './iteration.js'
import { setupSummaryPanel } from './summary.js'
import { setupHistoryPanel } from './history.js'

function showValue(select, value, labels) {
  const options = Object.entries(labels).map(([id, label]) => new Option(label, id))
  if (!value) {
    const unset = new Option('未指定', '')
    unset.hidden = unset.disabled = true
    options.unshift(unset)
  }
  select.replaceChildren(...options)
  select.value = value
}

export function strength(select, value) {
  const options = Object.entries(effortText).filter(([id]) =>
    id === value || ['minimal','low','medium','high','xhigh'].includes(id))
  showValue(select, value, Object.fromEntries(options))
}

let pageScope
export function optionScope() { return pageScope ?? (pref.get('option-scope') === 'chat' ? 'chat' : 'profile') }

const {preferences}=hasWorkspace ? await import('./preferences.js') : {
  preferences(){
    $('appearanceOptions').hidden=true
    for (const key of ['historyDepth','notifyTasks','exportPrefs','importPrefs']) $(key).disabled=true
    return {dirty:()=>false,reset(){},save:()=>true}
  }
}

function setupDisplayPanel(startChanged,lock) {
  const form=$('displayForm')
  const status=$('displayStatus')
  const extras=preferences(form,changed)
  const scope=form.elements.modelScope
  const save=$('saveDisplay')
  const mode=$('defaultMode'), goal=$('defaultGoal'), limit=$('defaultGoalLimit')
  const persistent=$('defaultGoalPersistent')
  const tasks=$('maxTasks'), taskError=$('taskError')
  let maxTasks, loadingTasks
  const tasksChanged=()=>!tasks.disabled && tasks.valueAsNumber!==maxTasks
  const modeHints={
    auto:'有项目时使用工作区模式，未选项目时仅聊天。',
    chat:'不使用工具。切换到工具模式后才可开启目标。',
    workspace:'发送前需要选择工作目录。',
    ask:'可使用工具，需要额外权限时会向你申请。',
    enhanced:'可读写主目录并联网。新建或重新打开对话后，首次发送前需确认服务商。',
    full:'发送时直接启用无沙箱，可联网、访问敏感文件和删除文件，命令无需审批。'
  }
  showValue(mode,'auto',{auto:'跟随项目',...permissionModes})
  function startValues(saved) {
    return {mode:mode.value,goal:goal.checked,limit:goal.checked ? limit.valueAsNumber : saved.limit,
      persistent:persistent.checked}
  }
  const names={log:'viewLog',tool:'viewTool',handoff:'viewHandoff'}
  function values() {
    return Object.fromEntries(Object.entries(names).map(([key,name])=>[key,form.elements[name].value]))
  }
  function changed() {
    const saved=viewPreferences()
    const start=startPreferences()
    $('defaultModeHint').textContent=modeHints[mode.value]
    limit.disabled=$('defaultLimitRow').hidden=!goal.checked
    $('openIteration').hidden=!persistent.checked
    $('defaultGoalHint').textContent=persistent.checked
      ? '开启目标时预选持续优化。可在「持续迭代优化」中设置分析模型。只读要求仅由提示词约束。'
      : '工具对话可在发送前开启目标，单独调整续做次数。'
    const dirty=extras.dirty() || tasksChanged() || scope.value!==optionScope() || form.elements.themeChoice.value!==themeChoice()
      || Object.entries(values()).some(([key,value])=>saved[key]!==value)
      || Object.entries(startValues(start)).some(([key,value])=>start[key]!==value)
    $('openDisplay').classList.toggle('dirty',dirty)
    const invalid=goal.checked && !limit.validity.valid
    $('defaultLimitError').hidden=!invalid
    save.disabled=!dirty || invalid || !tasks.validity.valid || !$('colorHex').validity.valid
    status.textContent=''
  }
  function choose(value) {
    for (const [key,name] of Object.entries(names)) form.elements[name].value=typeof value==='string'?value:value[key]
    changed()
  }
  form.onchange=changed
  goal.addEventListener('change',()=>{
    if (goal.checked) requestAnimationFrame(()=>limit.scrollIntoView({block:'nearest'}))
  })
  limit.oninput=changed
  tasks.oninput=()=>{
    taskError.hidden=tasks.validity.valid
    taskError.textContent=tasks.validity.valid?'':'请输入正整数。'
    changed()
  }
  $('expandDetails').onclick=()=>choose('open')
  $('foldDetails').onclick=()=>choose('closed')
  form.onsubmit=async event=>{
    event.preventDefault()
    if (save.disabled) return
    if (tasksChanged()) {
      lock(true)
      try {
        const result=await api('taskSettings',{maxTasks:tasks.valueAsNumber,previous:maxTasks})
        maxTasks=result.maxTasks
        taskError.hidden=true
      } catch (e) {
        taskError.textContent=e.message
        taskError.hidden=false
        tasks.focus()
        return
      } finally { lock(false) }
    }
    const extrasSaved=extras.save()
    setTheme(form.elements.themeChoice.value)
    pref.set('option-scope',scope.value)
    pageScope=pref.get('option-scope')===scope.value ? undefined : scope.value
    const previous=startPreferences()
    const next=startValues(previous)
    const savedStart=saveStartPreferences(next)
    const stored=saveView(values()) && extrasSaved && savedStart && !pageScope && pref.get('theme')===form.elements.themeChoice.value
    startChanged(previous,next)
    changed()
    status.textContent=stored?'已保存':'仅在当前页面生效'
  }
  return ()=>{
    loadingTasks?.abort()
    const request=loadingTasks=new AbortController()
    tasks.disabled=taskError.hidden=true
    tasks.value=''
    api('taskSettings',{},request.signal).then(result=>{
      if (request.signal.aborted) return
      tasks.value=maxTasks=result.maxTasks
      tasks.disabled=false
    }).catch(e=>{
      if (request.signal.aborted) return
      taskError.textContent=e.message
      taskError.hidden=false
    })
    const start=startPreferences()
    mode.value=start.mode
    syncChoice(mode)
    goal.checked=start.goal
    persistent.checked=start.persistent
    limit.value=start.limit
    form.elements.themeChoice.value=themeChoice()
    extras.reset()
    scope.value=optionScope()
    choose(viewPreferences())
    form.scrollTop=0
  }
}

function setupPolicyPanel(lock, applied) {
  const form=$('policyForm')
  const status=$('policyStatus')
  const save=$('savePolicy')
  const error=$('policyError')
  const loading=$('policyLoading')
  let selected,request,saved
  let testing

  function resetBrowser() {
    testing?.abort()
    testing=null
    $('testBrowser').disabled=false
    $('browserStatus').textContent=''
  }
  $('testBrowser').onclick=async()=>{
    resetBrowser()
    const controller=testing=new AbortController()
    const result=$('browserStatus')
    $('testBrowser').disabled=true
    result.className='muted'
    result.textContent='正在检测…'
    try {
      const {browserDisableAudioOutput}=values()
      const graphics=await api('testBrowser',{browserDisableAudioOutput},controller.signal)
      if (controller.signal.aborted) return
      result.className=graphics.canvas2d && graphics.webgl2?'passed':'danger'
      result.textContent='Canvas '+(graphics.canvas2d?'可用':'不可用')+' · WebGL 2 '+(graphics.webgl2?'可用':'不可用')
    } catch (e) {
      if (controller.signal.aborted) return
      result.className='danger'
      result.textContent=e.message
    } finally {
      if (testing===controller) $('testBrowser').disabled=false
    }
  }

  function values() {
    const changes={}
    for (const key of Object.keys(saved.policy)) {
      const input=form.elements.namedItem(key)
      if (!input) { changes[key]=saved.policy[key]; continue }
      if (input.type==='checkbox') changes[key]=input.hasAttribute('data-invert')?!input.checked:input.checked
      else changes[key]=input.type==='number'?input.valueAsNumber:input.value
    }
    // Keep the draft when toggling the switch, but don't submit invisible fields.
    if (!changes.auto) {
      for (const key of ['prepare','force','contextWarn','contextForce']) changes[key]=saved.policy[key]
    }
    if (!changes.browserCheck && 'browserDisableAudioOutput' in changes) {
      changes.browserDisableAudioOutput=saved.policy.browserDisableAudioOutput
    }
    if (changes.browserProxy && (!changes.browserCheck || changes.browserProxy!=='local')) {
      if (!changes.browserCheck) changes.browserProxy=saved.policy.browserProxy
      changes.browserProxyUrl=saved.policy.browserProxyUrl
    }
    return changes
  }
  function update() {
    if (!saved) return
    const next=values()
    $('teamPolicy').hidden=$('teamPolicy').disabled=next.teamLimit===undefined
    $('browserPolicy').hidden=next.browserCheck===undefined
    $('browserOptions').hidden=!next.browserCheck
    $('browserAudioPolicy').hidden=next.browserDisableAudioOutput===undefined
    $('browserAudioHint').textContent=next.browserDisableAudioOutput===undefined
      ? '等任务结束后重启本机服务，即可设置验证浏览器的音频输出。'
      : '默认开启，仅影响验证用的临时浏览器。'
    $('proxyOptions').hidden=!next.browserProxy
    const localProxy=next.browserCheck && next.browserProxy==='local'
    $('proxyAddress').hidden=form.elements.browserProxyUrl.disabled=!localProxy
    form.elements.browserProxyUrl.required=localProxy
    $('proxyHint').textContent={
      env:'读取启动服务时的 HTTP_PROXY、HTTPS_PROXY 等环境变量。未配置时直连。',
      direct:'所有网页都直连，不使用环境变量中的代理。',
      local:'仅公网网页使用此代理。支持 HTTP 或 HTTPS 的 CONNECT 隧道，不要填写账号和密码。'
    }[next.browserProxy] || ''
    if (!next.browserCheck) resetBrowser()
    $('sensitivePolicy').hidden=!next.sensitiveFiles || next.workspaceOnly
    $('sensitiveHint').hidden=next.workspaceOnly || !!next.sensitiveFiles
    $('thresholds').hidden=!next.auto
    for (const input of $('thresholds').querySelectorAll('input')) input.disabled=!next.auto
    const dirty=Object.entries(next).some(([k,v])=>v!==saved.policy[k])
    save.disabled=!dirty
    $('openPolicy').classList.toggle('dirty',dirty)
    status.textContent=error.textContent=''
  }
  form.oninput=update
  form.onchange=update
  form.addEventListener('invalid',event=>{
    const section=event.target.closest('details')
    if (section) section.open=true
  },true)
  form.onsubmit=async event=>{
    event.preventDefault()
    if (save.disabled || !saved) return
    const policy=values()
    if (policy.prepare>=policy.force) {
      error.textContent='交接提醒必须小于强制交接次数。'
      form.elements.prepare.focus()
      return
    }
    lock(true)
    save.textContent='保存中…'
    try {
      saved=await api('policy',{profile:selected,policy,version:saved.version})
      resetModelLists()
      applied(selected,saved.policy)
      update()
      status.textContent='已保存'
    } catch (e) { error.textContent=e.message }
    finally { lock(false); save.textContent='保存策略' }
  }
  function reset() {
    request?.abort()
    resetBrowser()
    saved=request=selected=null
    form.hidden=true
    save.disabled=true
    status.textContent=error.textContent=''
    $('openPolicy').classList.remove('dirty')
  }
  async function open(profile) {
    if (selected===profile && (saved || request)) return
    reset()
    selected=profile
    const controller=request=new AbortController()
    loading.textContent='正在读取…'
    $('policyScroll').scrollTop=0
    try {
      const data=await api('policy',{profile},controller.signal)
      if (controller.signal.aborted) return
      for (const [key,value] of Object.entries(data.policy)) {
        const input=form.elements.namedItem(key)
        if (!input) continue
        if (typeof value==='boolean') input.checked=input.hasAttribute('data-invert')?!value:value
        else input.value=value
      }
      saved=data
      form.querySelector('details').open=false
      form.hidden=false
      update()
    } catch (e) {
      if (!controller.signal.aborted) error.textContent=e.message
    } finally {
      if (request===controller) {
        request=null
        loading.textContent=''
      }
    }
  }
  return {reset,open}
}

export function setupSettings(toast, refresh, chooseProfile, reloadDefaults, templates, historyActions, startChanged) {
  const dialog = $('settings')
  const select = $('configProfile')
  const provider = $('configProvider')
  const model = $('configModel')
  const effort = $('configEffort')
  const verbosity = $('configVerbosity')
  const address = $('baseUrl')
  const key = $('apiKey')
  const confirm = $('confirmHost')
  const submit = $('saveConfig')
  const reload = $('reloadConfig')
  const editor = $('openConfig')
  const create = $('createProfile')
  const name = $('profileName')
  const advanced = $('advancedSettings')
  const toggle = $('advancedToggle')
  const directory = profile => profile === 'default' ? '~/.codex' : '~/.codex-' + profile
  const picker = modelPicker('configModel', { request: modelRequest, change: changed })
  let current, selected, active, loading, saving = false, clearing = false
  let editingProfile, opening = false, creating = false

  function error(text) {
    $('settingsError').textContent = text
    $('settingsError').hidden = !text
    if (text) $('settingsError').scrollIntoView({block:'nearest'})
  }
  function clearSecrets() {
    key.value = address.value = ''
    confirm.checked = clearing = false
    picker.cancel()
  }
  function showAddress(show) {
    $('addressRow').hidden = !show
    $('editAddress').setAttribute('aria-expanded', String(show))
    $('editAddress').querySelector('span').textContent = show ? '取消修改' : '修改地址'
    if (!show) address.value = ''
  }
  function host() {
    const url = $('addressRow').hidden ? selected?.host : address.value.trim()
    return relayUrl(url)?.host || ''
  }
  function editing() {
    return !selected || !$('addressRow').hidden || !!key.value || clearing
  }
  function preview() {
    return { confirmHost: host(), url: address.value.trim() || undefined,
      apiKey: clearing ? undefined : key.value.trim() || undefined }
  }
  function modelRequest() {
    const body = creating ? {} : { profile:select.value, provider:selected?.id, route:selected?.route, version:current.version }
    if (editing()) {
      if (!host() || !confirm.checked) {
        error('请先核对并勾选确认 API 主机，再获取模型。')
        return
      }
      body.preview = { ...preview(), route: selected?.route }
    }
    error('')
    return body
  }
  function diff() {
    const changes = {}
    if (model.value.trim() !== current?.model) changes.model = model.value.trim()
    if (effort.value && effort.value !== current?.effort) changes.effort = effort.value
    if (verbosity.value && verbosity.value !== current?.verbosity) changes.verbosity = verbosity.value
    if (selected && selected.id !== current?.provider) changes.provider = selected.id
    return changes
  }
  function keyHint() {
    const profile = creating ? name.value.trim() : select.value
    $('keyHint').textContent = $('keyRow').hidden || clearing ? ''
      : key.value ? '明文保存至 ' + (profileName(profile) ? directory(profile) + '/.env' : '此配置的 .env')
      : selected?.keyMode === 'mismatch' ? '地址已变更，请重新输入 Key'
      : selected?.keyMode === 'missing' ? '未找到 Key，请重新输入'
      : selected?.keyMode === 'variable' ? '当前使用环境变量' : ''
  }
  function changed() {
    if (!current && !creating) return
    const connection = editing()
    const confirmed = !!(host() && confirm.checked && (!key.value || key.value.trim()))
    picker.allowRefresh(!connection || confirmed)
    $('configModelRefresh').title = connection ? '直接向确认的 API 主机请求 /models' : '获取模型列表'
    const validModel = modelName(model.value.trim())
    if (creating) {
      const profile = name.value.trim()
      const cli = $('authCli').checked
      const taken = Array.from(select.options).some(o => o.value.toLowerCase() === profile.toLowerCase())
      create.disabled = saving || !profileName(profile) || taken || (!cli && (!confirmed || !validModel))
      $('saveHint').textContent = taken ? '配置已存在' : profile && !profileName(profile)
        ? '请用字母或数字开头，可含 . _ -' : !cli && model.value.trim() && !validModel ? '模型 ID 无效' : ''
      return
    }
    const validConnection = !connection || (confirmed && (selected || $('providerName').value.trim()))
    const profileChanged = connection || Object.keys(diff()).length > 0
    $('openAccount').classList.toggle('dirty',profileChanged)
    reload.disabled = saving || profileChanged
    const switching = active !== select.value
    submit.disabled = saving || (profileChanged
      ? !current.writable || !validConnection || !validModel
      : !switching)
    submit.textContent = switching ? (profileChanged ? '保存并切换配置' : '使用此配置')
      : !selected ? '保存并设为默认' : '保存配置'
    $('saveHint').textContent = profileChanged ? '同步到 CLI' : ''
    if (model.value.trim() && !modelName(model.value.trim())) $('saveHint').textContent = '模型 ID 无效'
  }
  function connectionChanged() {
    error('')
    confirm.checked = false
    const dirty = editing()
    const target = host()
    $('trustRow').hidden = !dirty || (!target && !address.value.trim())
    confirm.disabled = !target
    $('trustText').textContent = !target ? '请输入有效的 HTTPS 或本机地址'
      : clearing ? '确认清除 ' + target + ' 的 Key'
        : '允许向 ' + target + ' 发送请求' + (key.value ? '和新 Key' : '') + (creating ? '，预览模型将直连该主机' : '')
    keyHint()
    $('clearKey').textContent = clearing ? '撤销清除' : '清除 Key'
    key.disabled = clearing
    picker.reset(model.value)
    if (!dirty) picker.load()
    changed()
  }
  function expandAdvanced(show) {
    advanced.hidden = !show
    toggle.setAttribute('aria-expanded', String(show))
  }
  function providerChanged() {
    clearSecrets()
    syncChoice(provider)
    selected = current?.providers.find(item => item.id === provider.value)
    const auth = !selected?.editable ? 'CLI 认证' : selected.keyMode === 'none' ? '未设置 Key' : 'API Key 认证'
    $('authValue').textContent = !selected ? '新 API 连接' : selected.name === 'API'
      ? auth : selected.name + ' · ' + auth
    $('hostValue').textContent = selected?.host || ''
    $('hostRow').hidden = !selected?.host
    toggle.hidden = !selected
    $('providerHeader').hidden = provider.hidden = !selected
    $('addProvider').hidden = !current?.canChangeDefault
    $('providerNameRow').hidden = $('providerName').hidden = creating || !!selected
    $('providerName').value = ''
    $('editAddress').hidden = !selected?.editable
    showAddress(!selected)
    $('keyRow').hidden = !!selected && !selected.editable
    $('clearKey').hidden = selected?.keyMode !== 'saved'
    key.placeholder = selected?.keyMode === 'saved' ? '已保存，输入新 Key 可替换' : '输入 API Key，无认证可留空'
    model.value = selected && selected.id === current.provider ? current.model : ''
    connectionChanged()
  }

  function reset() {
    loading?.abort()
    loading = null
    clearSecrets()
    current = selected = null
    $('openAccount').classList.remove('dirty')
    expandAdvanced(false)
    error('')
    $('settingsBody').hidden = $('settingsFooter').hidden = true
    reload.disabled = true
    $('loadStatus').textContent = ''
    $('loadStatus').className = ''
  }
  function updateEditor() {
    const file = directory(select.value) + '/config.toml'
    $('configDirectory').textContent = directory(select.value)
    editor.disabled = opening || saving || !select.value || current?.writable === false
    editor.querySelector('.editor-name').hidden = current?.writable === false
    editor.title = current?.writable === false ? '共享配置只读' : '在 VS Code 中打开 ' + file
    editor.setAttribute('aria-label', editor.title)
  }
  const navigation=dialog.querySelector('.settings-tabs')
  const tabs=Array.from(navigation.querySelectorAll('[role=tab]'))
  const narrow=matchMedia('(max-width:710px)')
  const orientation=()=>navigation.setAttribute('aria-orientation',narrow.matches?'horizontal':'vertical')
  narrow.addEventListener('change',orientation)
  orientation()
  const display=setupDisplayPanel(startChanged,lock)
  const summary=setupSummaryPanel(lock)
  const iteration=setupIterationPanel(lock)
  const history=setupHistoryPanel(lock,historyActions)
  const strategy=setupPolicyPanel(lock,(profile,policy)=>{ if (profile===active) reloadDefaults(policy) })
  let page,locked=false
  function lock(value) {
    locked=value
    dialog.inert=value
  }
  function navigate(tab) {
    if (saving || locked || tab.disabled || tab.hidden) return
    page=tab
    for (const item of tabs) {
      const current=tab===item
      item.setAttribute('aria-selected',String(current))
      item.tabIndex=current?0:-1
      $(item.getAttribute('aria-controls')).hidden=!current
    }
    const account=tab===$('openAccount')
    const policy=tab===$('openPolicy')
    $('settingsTitle').textContent=account&&creating?'新建配置':tab.textContent.trim()
    $('settingsScope').textContent=tab===$('openTemplates') ? '此浏览器' : ['openSummary','openIteration'].includes(tab.id)?'所有配置':''
    reload.hidden=!account || creating
    if (account || policy) {
      const scroll=$(policy?'policyScroll':'configScroll')
      if ($('profileRow').parentNode!==scroll) scroll.prepend($('profileRow'))
      if (policy) strategy.open(select.value)
      else if (!creating && !loading && !current) load()
    } else if (tab===$('openSummary')) summary.open()
    else if (tab===$('openIteration')) iteration.open()
    else if (tab===$('openChats')) history.open(Array.from(select.options,o=>o.value),select.value)
  }
  for (const tab of tabs) tab.onclick=()=>navigate(tab)
  navigation.onkeydown=event=>{
    if (!['ArrowLeft','ArrowRight','ArrowUp','ArrowDown','Home','End'].includes(event.key)) return
    const options=tabs.filter(tab=>!tab.disabled && !tab.hidden)
    const dir=['ArrowLeft','ArrowUp'].includes(event.key)?-1:1
    const index=event.key==='Home'?0:event.key==='End'?options.length-1:(options.indexOf(page)+dir+options.length)%options.length
    event.preventDefault()
    options[index].focus()
    navigate(options[index])
  }

  editor.onclick = async () => {
    if (editor.disabled) return
    const profile = select.value
    editingProfile = profile
    opening = true
    updateEditor()
    try { await api('openConfig', { profile }) }
    catch (e) {
      editingProfile = null
      if (dialog.open && profile === select.value) error(e.message)
    } finally { opening = false; updateEditor() }
  }
  function modelOptions() {
    strength(effort, current?.effort || '')
    showValue(verbosity, current?.verbosity || '', {low:'精简', medium:'适中', high:'详细'})
  }
  async function load(force = false) {
    reset()
    updateEditor()
    const request = new AbortController()
    loading = request
    $('loadStatus').textContent = '读取中…'
    $('loadStatus').className = 'progress'
    try {
      const result = await api('settings', {profile: select.value, refresh:force}, request.signal)
      if (request.signal.aborted) return
      current = result
      $('loadStatus').textContent = current.writable ? '' : '共享配置只读'
      $('configFields').disabled = !current.writable
      provider.replaceChildren(...current.providers.map(p => {
        const option = new Option(p.name,p.id)
        option.dataset.note = providerNote(p)
        if (current.providers.some(other => p !== other && p.name === other.name && providerNote(other) === providerNote(p))) {
          option.dataset.detail = p.id
        }
        return option
      }))
      provider.disabled = !current.canChangeDefault
      provider.value = current.provider
      modelOptions()
      $('settingsBody').hidden = $('settingsFooter').hidden = false
      providerChanged()
    } catch (e) {
      if (request.signal.aborted) return
      $('loadStatus').textContent = ''
      reload.disabled = false
      error(e.message)
    } finally {
      if (!request.signal.aborted) {
        loading = null
        updateEditor()
        $('loadStatus').className = ''
      }
    }
  }

  function busy(value) {
    saving = value
    updateEditor()
    reload.disabled = value || $('profileRow').hidden
    for (const tab of tabs) tab.disabled=value || (creating && tab===$('openPolicy'))
    select.disabled = $('newProfile').disabled = dialog.querySelector('.close').disabled = value
    $('configFields').disabled = value || (!creating && !current?.writable)
    create.disabled = name.disabled = $('authType').disabled = $('cancelProfile').disabled = value
    submit.disabled = value
  }
  async function save() {
    if (creating || !current || submit.disabled || saving) return
    const profile = select.value
    const body = { profile, version:current.version, changes: diff() }
    if (!editing() && !Object.keys(body.changes).length && profile !== active) {
      dialog.close()
      chooseProfile(profile)
      return
    }
    if (editing()) {
      if (!host() || !confirm.checked) return error('请核对并确认 API 主机。')
      if (selected && selected.keyMode !== 'none' && address.value && !key.value.trim()) {
        return error('更换地址需要重新输入 Key，原凭证不会转发。')
      }
      body.connection = { ...preview(), ...(selected ? {id:selected.id, route:selected.route}
        : {create:true, name:$('providerName').value.trim()}) }
      if (clearing) body.connection.apiKey = null
    }
    picker.cancel()
    busy(true)
    error('')
    submit.textContent = '保存中…'
    try {
      const result = await api('save',body)
      resetModelLists()
      clearSecrets()
      dialog.close()
      if (profile !== active || body.connection || body.changes.provider) chooseProfile(profile, true)
      // A profile switch reloads the composer automatically.
      if (profile === active || !active) reloadDefaults()
      toast(result.overridden ? '已写入，部分设置受更高优先级配置覆盖。'
        : body.connection?.create ? '已设为默认服务商' : profile + ' 的配置已保存')
    } catch (e) {
      if (e.code === 'staleConfig') {
        reset()
      }
      error(e.message)
    } finally { busy(false); changed() }
  }

  function nameChanged() {
    const profile = name.value.trim()
    if ($('authCli').checked) {
      const hint = $('loginHint')
      hint.replaceChildren('创建后在终端登录')
      if (profileName(profile)) {
        const command = 'codex-profile login ' + profile
        hint.append(el('code','',command),copyButton(command))
      }
    }
    keyHint()
    changed()
  }
  function selectAuth() {
    const cli = $('authCli').checked
    clearSecrets()
    error('')
    $('settingsBody').hidden = cli
    $('loginHint').hidden = !cli
    if (!cli) {
      $('configFields').disabled = false
      modelOptions()
      providerChanged()
    }
    nameChanged()
  }
  function createMode(show,loadProfile=true) {
    reset()
    creating = show
    $('settingsTitle').textContent = show ? '新建配置' : '配置管理'
    $('openPolicy').disabled = show
    $('profileRow').hidden = reload.hidden = submit.hidden = show
    $('connectionSummary').hidden = show
    $('createBox').hidden = create.hidden = !show
    $('cancelProfile').hidden = !show || !select.length
    $('configScroll').scrollTop = 0
    if (show) {
      name.value = ''
      $('authApi').checked = true
      $('settingsFooter').hidden = false
      selectAuth()
      name.focus()
    } else if (loadProfile) return load()
  }
  $('authType').onchange = selectAuth
  name.oninput = nameChanged
  $('createBox').onsubmit = async event => {
    event.preventDefault()
    if (!creating || saving || create.disabled) return
    const profile = name.value.trim()
    const draft = $('authCli').checked ? {profile} : {profile,connection:preview(),changes:diff()}
    picker.cancel()
    busy(true)
    error('')
    create.textContent = '创建中…'
    try {
      const result = await api('createProfile', draft)
      clearSecrets()
      await refresh()
      dialog.close()
      chooseProfile(profile, true)
      toast(result.overridden ? '已创建，部分设置受更高优先级配置覆盖。' :
        draft.connection ? '已切换至 ' + profile : '已创建 ' + profile + '，请在终端完成登录')
    } catch (e) {
      if (e.code === 'profileCreated') {
        await refresh()
        select.add(new Option(profile,profile))
        select.value = profile
        await createMode(false)
        if (current?.canChangeDefault) {
          expandAdvanced(true)
          $('addProvider').click()
        }
      }
      error(e.message)
    } finally {
      create.textContent = '创建并使用'
      busy(false)
      changed()
    }
  }
  dialog.oncancel = e => {
    if (saving || locked || (page===$('openChats') && history.back()) || templates.cancelEdit()) e.preventDefault()
  }
  dialog.onclose = () => {
    if (!dialog.open) {
      editingProfile=null
      summary.reset()
      iteration.reset()
      history.reset()
      strategy.reset()
      reset()
    }
  }
  // Returning from VS Code must never discard a pending key or form change.
  window.addEventListener('focus', async () => {
    if (!dialog.open || !editingProfile || editingProfile !== select.value || $('profileRow').hidden
      || saving || loading || (current && reload.disabled)) return
    const version = current?.version
    await load()
    if (current && current.version !== version && select.value === active) reloadDefaults()
  })
  reload.onclick = async () => {
    resetModelLists()
    await load(true)
    if (current && select.value === active) reloadDefaults()
  }
  select.onchange = () => {
    strategy.reset()
    if (page===$('openPolicy')) {
      reset()
      strategy.open(select.value)
    } else load()
  }
  $('newProfile').onclick = () => createMode(true)
  $('cancelProfile').onclick = () => createMode(false)
  toggle.onclick = () => expandAdvanced(advanced.hidden)
  $('addProvider').onclick = () => { provider.value = ''; providerChanged(); $('providerName').focus() }
  $('cancelProvider').onclick = () => { provider.value = current.provider; providerChanged(); $('configProviderButton').focus() }
  provider.onchange = providerChanged
  $('editAddress').onclick = () => {
    showAddress($('addressRow').hidden)
    key.value = ''
    clearing = false
    connectionChanged()
    if (!$('addressRow').hidden) address.focus()
  }
  $('useOpenAI').onclick = () => {
    address.value = 'https://api.openai.com/v1'
    if (!creating && !selected && !$('providerName').value) $('providerName').value = 'OpenAI API'
    address.oninput()
  }
  $('clearKey').onclick = () => {
    clearing = !clearing
    key.value = ''
    showAddress(false)
    connectionChanged()
  }
  $('providerName').oninput = effort.onchange = verbosity.onchange = confirm.onchange = changed
  address.oninput = () => {
    key.value = ''
    if (!selected) model.value = ''
    connectionChanged()
  }
  key.oninput = connectionChanged
  submit.onclick = save
  return (profiles, profile, firstTab='openAccount', chat) => {
    active = profile
    select.replaceChildren(...profiles.map(p=>new Option(p,p)))
    select.value = profiles.includes(active) ? active : profiles[0] || ''
    for (const tab of tabs) tab.classList.remove('dirty')
    display()
    templates.reset(chat)
    summary.reset()
    iteration.reset()
    strategy.reset()
    createMode(!profiles.length,false)
    navigate(creating && firstTab==='openPolicy' ? $('openAccount') : $(firstTab))
    dialog.showModal()
    if (creating && page===$('openAccount')) name.focus()
    else page.focus({preventScroll:true})
  }
}
