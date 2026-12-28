import { effortText, modelName, profileName, relayUrl, providerNote } from './rules.js'
import { modelPicker, resetModelLists } from './models.js'
import { syncChoice } from './choices.js'
import { $, copyButton, el } from './render.js'
import { pref, saveView, viewPreferences } from './storage.js'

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

export function setupSettings(api, toast, refresh, chooseProfile, reloadDefaults) {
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
  const scope = $('configScope')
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
    reload.disabled = saving || profileChanged || scope.value !== optionScope()
    const switching = active !== select.value
    submit.disabled = saving || (profileChanged
      ? !current.writable || !validConnection || !validModel
      : !switching && scope.value === optionScope())
    const preferenceOnly = !profileChanged && scope.value !== optionScope()
    submit.textContent = preferenceOnly ? '保存偏好' : switching ? (profileChanged ? '保存并切换配置' : '使用此配置')
      : !selected ? '保存并设为默认' : '保存配置'
    $('saveHint').textContent = preferenceOnly ? '仅此浏览器' : profileChanged ? '同步到 CLI' : ''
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
  const display = $('displayDialog')
  const displayFields = {log:$('viewLog'),tool:$('viewTool'),handoff:$('viewHandoff')}
  function displayDefaults(value) {
    for (const [kind,input] of Object.entries(displayFields)) {
      input.value = typeof value==='string' ? value : value[kind]
      syncChoice(input)
    }
  }
  $('openDisplay').onclick = () => {
    displayDefaults(viewPreferences())
    display.showModal()
  }
  $('expandDetails').onclick = ()=>displayDefaults('open')
  $('foldDetails').onclick = ()=>displayDefaults('closed')
  $('displayForm').onsubmit = event=>{
    event.preventDefault()
    const values = Object.fromEntries(Object.entries(displayFields).map(([kind,input])=>[kind,input.value]))
    const saved = saveView(values)
    display.close()
    toast(saved?'已保存显示偏好':'浏览器无法存储，偏好仅在此页面生效。')
  }

  let summaries
  $('openSummary').onclick = $('policySummary').onclick = async () => {
    if (creating || saving) return
    try {
      summaries ??= (await import('./summary.js')).summaryDialog(toast)
      await summaries()
    } catch (e) { toast(e.message) }
  }

  const policyDialog = $('policyDialog')
  const form = $('policyForm')
  $('openPolicy').onclick = async () => {
    const profile = select.value
    if (saving || !profile) return
    const button = $('openPolicy')
    button.disabled = true
    try {
      const {policy,version} = await api('policy',{profile})
      if (select.value !== profile || !dialog.open || creating) return
      $('policyTitle').textContent = profile + ' · 运行策略'
      $('policyIntro').textContent = profile.toLowerCase()==='pirten'
        ? '这是网页的本机偏好，可自行调整。Pirten 仅用于可公开的个人项目，代码和工具结果可能用于训练及对外授权。'
        : '仅影响当前配置的网页任务。策略保存在本机，单轮任务不限制时长。'
      $('policyError').textContent = ''
      for (const [key,value] of Object.entries(policy)) {
        const input = form.elements.namedItem(key)
        if (typeof value === 'boolean') input.checked = value
        else input.value = value
      }
      form.onsubmit = async e => {
        e.preventDefault()
        const changes = {}
        for (const key of Object.keys(policy)) {
          const input = form.elements.namedItem(key)
          changes[key] = input.type==='checkbox' ? input.checked : input.type==='number' ? input.valueAsNumber : input.value
        }
        $('savePolicy').disabled = true
        try {
          await api('policy',{profile,policy:changes,version})
          resetModelLists()
          if (profile===active) reloadDefaults()
          policyDialog.close()
          toast('已保存 '+profile+' 的运行策略')
        } catch (error) { $('policyError').textContent=error.message }
        finally { $('savePolicy').disabled=false }
      }
      policyDialog.showModal()
      form.scrollTop = 0
    } catch (e) { error(e.message) }
    finally { button.disabled=false }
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
    $('openPolicy').disabled = value
    scope.disabled = value
    select.disabled = $('newProfile').disabled = dialog.querySelector('.close').disabled = value
    $('configFields').disabled = value || (!creating && !current?.writable)
    create.disabled = name.disabled = $('authType').disabled = $('cancelProfile').disabled = value
    submit.disabled = value
  }
  async function save() {
    if (creating || !current || submit.disabled || saving) return
    const profile = select.value
    const body = { profile, version:current.version, changes: diff() }
    if (!editing() && !Object.keys(body.changes).length && scope.value === optionScope() && profile !== active) {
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
      const profileChanged = !!body.connection || Object.keys(body.changes).length > 0
      const result = profileChanged ? await api('save',body) : null
      if (profileChanged) resetModelLists()
      const scopeChanged = scope.value !== optionScope()
      if (scopeChanged) {
        pref.set('option-scope',scope.value)
        pageScope = pref.get('option-scope') === scope.value ? undefined : scope.value
      }
      clearSecrets()
      dialog.close()
      if (profileChanged) {
        if (profile !== active || body.connection || body.changes.provider) chooseProfile(profile, true)
        // A profile switch reloads the composer automatically.
        if (profile === active || !active) reloadDefaults()
      }
      if (scopeChanged && pageScope) return toast('浏览器无法存储偏好，生效范围仅在此页面保留。')
      if (!profileChanged) return toast('已保存对话选项的生效范围')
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
  function createMode(show) {
    reset()
    creating = show
    $('settingsTitle').querySelector('span').textContent = show ? '新建配置' : '配置管理'
    $('openDisplay').hidden = $('openSummary').hidden = $('profileRow').hidden = reload.hidden = submit.hidden = show
    $('connectionSummary').hidden = $('scopeRow').hidden = show
    $('createBox').hidden = create.hidden = !show
    $('cancelProfile').hidden = !show || !select.length
    dialog.querySelector('.dialog-body').scrollTop = 0
    if (show) {
      name.value = ''
      $('authApi').checked = true
      $('settingsFooter').hidden = false
      selectAuth()
      name.focus()
    } else return load()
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
  dialog.oncancel = e => { if (saving) e.preventDefault() }
  dialog.onclose = () => { if (!dialog.open) { editingProfile = null; reset() } }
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
  select.onchange = () => load()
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
  $('providerName').oninput = effort.onchange = verbosity.onchange = confirm.onchange = scope.onchange = changed
  address.oninput = () => {
    key.value = ''
    if (!selected) model.value = ''
    connectionChanged()
  }
  key.oninput = connectionChanged
  submit.onclick = save
  return (profiles, profile) => {
    active = profile
    scope.value = optionScope()
    syncChoice(scope)
    select.replaceChildren(...profiles.map(p=>new Option(p,p)))
    select.value = profiles.includes(active) ? active : profiles[0] || ''
    dialog.showModal()
    createMode(!profiles.length)
  }
}
