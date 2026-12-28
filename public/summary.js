import { $ } from './render.js'
import { api } from './api.js'
import { syncChoice } from './choices.js'
import { modelPicker } from './models.js'
import { modelName } from './rules.js'

// This form belongs to the settings window, not to the currently selected
// chat profile. Keep its edits when switching tabs in that window.
export function setupSummaryPanel(lock) {
  const form = $('summaryForm')
  const profile = $('summaryProfile')
  const model = $('summaryModel')
  const count = $('summaryCount')
  const consent = $('summaryConsent')
  const ai = $('summaryAI')
  const save = $('saveSummary')
  const error = $('summaryError')
  const status = $('summaryStatus')
  const picker = modelPicker('summaryModel',{request:()=>target && {
    profile:profile.value,provider:target.id,route:target.route
  },change:changed})
  let settings, target, lookup, loading

  function values() {
    return {profile:ai.checked?profile.value:'',model:ai.checked?model.value.trim():'',
      count:count.valueAsNumber,route:ai.checked?target?.route || '':''}
  }
  function changed() {
    const invalid = ai.checked && (!target || !consent.checked || !modelName(model.value.trim()))
    const dirty = settings && (ai.checked!==!!settings.profile ||
      Object.entries(values()).some(([k,v])=>v!==settings[k]))
    $('openSummary').classList.toggle('dirty',!!dirty)
    $('lessHistory').disabled = count.valueAsNumber<=10
    $('moreRecent').disabled = count.valueAsNumber>=80
    save.disabled = !dirty || !!invalid || !count.validity.valid
    status.textContent = ''
  }

  async function select() {
    lookup?.abort()
    const controller = lookup = new AbortController()
    const selected = profile.value
    target = null
    consent.checked = false
    $('summaryConsentRow').hidden = true
    error.textContent = ''
    const saved = selected && selected===settings.profile
    picker.reset(saved ? settings.model : '',selected?'正在读取配置…':'')
    picker.allowRefresh(false)
    $('summaryModelToggle').disabled = true
    $('summaryTarget').setAttribute('aria-busy',String(!!selected))
    changed()
    if (!selected) return
    try {
      const data = await api('settings',{profile:selected,refresh:true},controller.signal)
      if (controller.signal.aborted) return
      const provider = data.providers.find(p=>p.id===data.provider)
      if (!provider || ['missing','mismatch'].includes(provider.keyMode)) throw new Error('请检查摘要配置的连接和凭证。')
      target = provider
      const destination = [selected,provider.host || provider.name].join(' · ')
      $('summaryConsentText').textContent = '允许将各配置的历史问答、文件路径和执行摘要发送至 '+destination
      $('summaryConsentRow').hidden = false
      if (saved && settings.route!==provider.route) error.textContent = '连接已变化，请重新确认。'
      consent.checked = saved && settings.route===provider.route
      picker.reset(saved?settings.model:data.model)
      picker.allowRefresh(true)
      $('summaryModelToggle').disabled = false
      picker.load()
    } catch (e) {
      if (controller.signal.aborted) return
      error.textContent = e.message
      picker.reset(saved?settings.model:'')
    } finally {
      if (!controller.signal.aborted) {
        $('summaryTarget').setAttribute('aria-busy','false')
        changed()
      }
    }
  }

  function updateMode() {
    $('summaryTarget').hidden = !ai.checked
    $('summaryCountLabel').textContent = ai.checked ? '模型不可用时保留' : '保留近期消息'
    $('summaryRange').textContent = ai.checked ? '10–80 条，失败时自动使用本地摘要。' : '10–80 条，用户与助手各计一条。'
    if (!ai.checked) {
      error.textContent = ''
      $('summaryTarget').setAttribute('aria-busy','false')
      lookup?.abort()
      picker.cancel()
    } else if (profile.value && !target) select()
    changed()
  }

  profile.onchange = select
  form.elements.methodChoice.forEach(radio=>{ radio.onchange=updateMode })
  consent.onchange = count.oninput = changed
  function adjust(delta) {
    count.value = Math.max(10,Math.min(80,(count.valueAsNumber || 40)+delta))
    changed()
  }
  $('lessHistory').onclick = ()=>adjust(-5)
  $('moreRecent').onclick = ()=>adjust(5)
  form.onsubmit = async event=>{
    event.preventDefault()
    if (save.disabled) return
    const body = {...values(),version:settings.version,confirmed:consent.checked}
    lock(true)
    picker.cancel()
    save.textContent='保存中…'
    try {
      settings = await api('summary',body)
      if (!settings.profile) {
        consent.checked=false
        profile.value=''
        syncChoice(profile)
        select()
      }
      changed()
      error.textContent=''
      status.textContent='已保存'
    } catch (e) { error.textContent=e.message }
    finally { save.textContent='保存摘要设置'; lock(false) }
  }

  function reset() {
    loading?.abort()
    lookup?.abort()
    picker.cancel()
    settings = target = loading = null
    status.textContent = error.textContent = ''
    save.disabled = true
    form.hidden = true
  }

  async function open() {
    if (settings || loading) return
    const controller = loading = new AbortController()
    $('summaryLoading').textContent='正在读取…'
    try {
      const [current,{profiles}] = await Promise.all([api('summary',{},controller.signal),api('profiles',{},controller.signal)])
      if (controller.signal.aborted) return
      settings = current
      const items = profiles.map(name=>new Option(name,name))
      if (current.profile && !profiles.includes(current.profile)) items.push(new Option(current.profile+'（不可用）',current.profile))
      profile.replaceChildren(new Option('选择配置',''),...items)
      profile.value = current.profile
      syncChoice(profile)
      count.value = current.count
      form.elements.methodChoice.value=current.profile?'model':'local'
      form.hidden=false
      $('summaryScroll').scrollTop=0
      if (!current.profile) select()
      updateMode()
    } catch (e) {
      if (!controller.signal.aborted) error.textContent=e.message
    } finally {
      if (loading===controller) {
        loading=null
        $('summaryLoading').textContent=''
      }
    }
  }
  return {open,reset}
}
