import { api } from './api.js'
import { $ } from './render.js'
import { syncChoice } from './choices.js'
import { modelPicker } from './models.js'
import { modelName, effortText, providerNote } from './rules.js'

export function setupIterationPanel(lock) {
  const form=$('iterationForm'), profile=$('iterationProfile'), model=$('iterationModel')
  const effort=$('iterationEffort'), prompt=$('iterationPrompt'), consent=$('iterationConsent')
  const timeout=$('iterationTimeout')
  const save=$('saveIteration'), status=$('iterationStatus'), error=$('iterationError')
  const picker=modelPicker('iterationModel',{request:()=>target && {
    profile:profile.value,provider:target.id,route:target.route
  },change:changed})
  let saved,target,loading,lookup
  effort.replaceChildren(new Option('跟随所选模型',''),...Object.entries(effortText)
    .filter(([k])=>['minimal','low','medium','high','xhigh'].includes(k)).map(([k,v])=>new Option(v,k)))

  function values() {
    return {profile:profile.value,route:target?.route || '',model:profile.value?model.value.trim():'',
      effort:effort.value,prompt:prompt.value.trim(),...(!timeout.disabled && {timeoutMinutes:timeout.valueAsNumber})}
  }
  function changed() {
    const data=values()
    const dirty=saved && Object.keys(data).some(key=>data[key]!==saved[key])
    $('openIteration').classList.toggle('dirty',!!dirty)
    save.disabled=!dirty || !data.prompt || !timeout.validity.valid || !!data.profile && (!target || !modelName(data.model) || !consent.checked)
    status.textContent=''
  }
  async function select() {
    lookup?.abort()
    const request=lookup=new AbortController()
    const name=profile.value
    const previous=name && name===saved.profile
    target=null
    consent.checked=false
    $('iterationConsentRow').hidden=true
    $('iterationTarget').hidden=!name
    $('iterationModelToggle').disabled=true
    error.textContent=''
    picker.reset(previous?saved.model:'',name?'正在读取配置…':'')
    picker.allowRefresh(false)
    changed()
    if (!name) return
    try {
      const data=await api('settings',{profile:name,refresh:true},request.signal)
      if (request.signal.aborted) return
      const provider=data.providers.find(p=>p.id===data.provider)
      if (!provider || ['missing','mismatch'].includes(provider.keyMode)) throw new Error('请检查分析配置的连接和凭证。')
      target=provider
      $('iterationConsentText').textContent='允许将各配置的任务资料和相关文件内容发送给 '+name+' · '+providerNote(target)+'，并按主任务权限进行分析。'
      $('iterationConsentRow').hidden=false
      consent.checked=previous && saved.route===target.route
      if (previous && !consent.checked) error.textContent='连接已变化，请重新确认。'
      picker.reset(previous?saved.model:data.model)
      picker.allowRefresh(true)
      $('iterationModelToggle').disabled=false
      picker.load()
    } catch (e) {
      if (request.signal.aborted) return
      error.textContent=e.message
      picker.reset(previous?saved.model:'')
    }
    changed()
  }
  profile.onchange=select
  consent.onchange=effort.onchange=prompt.oninput=timeout.oninput=changed
  $('restoreIteration').onclick=()=>{ prompt.value=saved.defaultPrompt; changed() }
  form.onsubmit=async event=>{
    event.preventDefault()
    if (save.disabled) return
    lock(true)
    try {
      saved=await api('iteration',{...values(),version:saved.version,confirmed:consent.checked})
      changed()
      error.textContent=''
      status.textContent='已保存'
    } catch (e) { error.textContent=e.message }
    finally { lock(false) }
  }
  function reset() {
    loading?.abort()
    lookup?.abort()
    picker.cancel()
    saved=target=loading=null
    status.textContent=error.textContent=''
    $('iterationModelToggle').disabled=true
    form.hidden=save.disabled=true
  }
  async function open() {
    if (saved || loading) return
    const request=loading=new AbortController()
    $('iterationLoading').textContent='正在读取…'
    try {
      const [data,{profiles}]=await Promise.all([api('iteration',{},request.signal),api('profiles',{},request.signal)])
      if (request.signal.aborted) return
      saved=data
      const options=profiles.map(name=>new Option(name,name))
      if (data.profile && !profiles.includes(data.profile)) options.push(new Option(data.profile+'（不可用）',data.profile))
      profile.replaceChildren(new Option('跟随主模型（独立会话）',''),...options)
      profile.value=data.profile
      effort.value=data.effort
      // Static files can update before the running local service restarts.
      timeout.disabled=data.timeoutMinutes===undefined
      timeout.value=data.timeoutMinutes ?? 5
      if (timeout.disabled) $('iterationTiming').textContent='当前服务仍使用旧版 5 分钟时限。重启本机服务并刷新页面后可调整。'
      syncChoice(profile)
      syncChoice(effort)
      prompt.value=data.prompt
      form.hidden=false
      $('iterationScroll').scrollTop=0
      select()
    } catch (e) { if (!request.signal.aborted) error.textContent=e.message }
    finally {
      if (loading===request) {
        $('iterationLoading').textContent=''
        loading=null
      }
    }
  }
  return {open,reset}
}
