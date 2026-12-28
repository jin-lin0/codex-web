import { $ } from './render.js'
import { api } from './api.js'
import { syncChoice } from './choices.js'
import { modelPicker } from './models.js'
import { modelName } from './rules.js'

export function summaryDialog(toast) {
  const dialog = $('summaryDialog')
  const profile = $('summaryProfile')
  const model = $('summaryModel')
  const count = $('summaryCount')
  const consent = $('summaryConsent')
  const save = $('saveSummary')
  const error = $('summaryError')
  const picker = modelPicker('summaryModel',{request:()=>target && {
    profile:profile.value,provider:target.id,route:target.route
  },change:changed})
  let settings, target, lookup, saving = false

  function changed() {
    const invalid = profile.value && (!target || !consent.checked || !modelName(model.value.trim()))
    save.disabled = saving || !settings || !!invalid || !count.validity.valid
  }

  async function select() {
    lookup?.abort()
    const controller = lookup = new AbortController()
    const selected = profile.value
    target = null
    consent.checked = false
    $('summaryConsentRow').hidden = true
    $('summaryTarget').hidden = !selected
    error.textContent = ''
    const saved = selected && selected===settings.profile
    picker.reset(saved ? settings.model : '',selected?'正在核对摘要配置…':'')
    picker.allowRefresh(false)
    changed()
    if (!selected) return
    try {
      const data = await api('settings',{profile:selected,refresh:true},controller.signal)
      if (controller.signal.aborted) return
      const provider = data.providers.find(p=>p.id===data.provider)
      if (!provider || ['missing','mismatch'].includes(provider.keyMode)) throw new Error('摘要连接不可用，请检查服务商和凭证。')
      target = provider
      const destination = [selected,provider.name,provider.host].filter(Boolean).join(' · ')
      $('summaryConsentText').textContent = '允许将所有配置中需要交接的历史问答、文件相对路径、执行状态和已有摘要发送给 '+destination
      $('summaryConsentRow').hidden = false
      if (saved && settings.route !== provider.route) error.textContent = '摘要服务商或连接已变化。请核对后重新保存，此前使用本地摘要。'
      consent.checked = saved && settings.route===provider.route
      picker.reset(saved?settings.model:data.model)
      picker.allowRefresh(true)
      picker.load()
    } catch (e) {
      if (controller.signal.aborted) return
      error.textContent = e.message+' 可以选择本地整理或其他配置。'
      picker.reset(saved?settings.model:'')
    } finally { if (!controller.signal.aborted) changed() }
  }

  profile.onchange = select
  consent.onchange = count.oninput = changed
  dialog.oncancel = e=>{ if (saving) e.preventDefault() }
  dialog.onclose = ()=>{ lookup?.abort(); picker.cancel() }
  $('summaryForm').onsubmit = async event=>{
    event.preventDefault()
    if (save.disabled || saving) return
    const body = {version:settings.version,profile:profile.value,count:count.valueAsNumber,
      model:profile.value?model.value.trim():'',route:target?.route || '',confirmed:consent.checked}
    saving = dialog.inert = true
    picker.cancel()
    try {
      await api('summary',body)
      dialog.close()
      toast(body.profile?'全局交接摘要已设为 '+body.profile+' · '+body.model:'交接时仅使用本地整理')
    } catch (e) { error.textContent = e.message }
    finally { saving = dialog.inert = false; changed() }
  }

  return async () => {
    if (dialog.open) return
    const [current,{profiles}] = await Promise.all([api('summary'),api('profiles')])
    if (!$('settings').open || dialog.open) return
    settings = current
    const items = profiles.map(name=>new Option(name,name))
    if (current.profile && !profiles.includes(current.profile)) items.push(new Option(current.profile+'（不可用）',current.profile))
    profile.replaceChildren(new Option('本地整理 · 不调用模型',''),...items)
    profile.value = current.profile
    syncChoice(profile)
    count.value = current.count
    dialog.showModal()
    dialog.querySelector('.dialog-body').scrollTop = 0
    await select()
  }
}
