import {$,el,icon} from './render.js'
import {pref,backgroundChoice,backgroundColor,backgrounds,validBackground} from './storage.js'
import {previewTheme} from './sidebar.js'

export function depth() {
  const value=Number(pref.get('history-depth') ?? 3)
  return Number.isSafeInteger(value) && value>=0 && value<=100 ? value : 3
}
export const enabled=()=>pref.get('notifications')==='on'

function palette(form,changed) {
  const picker=$('colorPicker'),hex=$('colorHex'),hint=$('colorHint')
  const swatches=new Map()
  for (const [name,[title]] of Object.entries({...backgrounds,custom:['自选']})) {
    const label=el('label'),radio=el('input'),chip=el('span','color-sample')
    radio.type='radio'
    radio.name='background'
    radio.value=name
    chip.append(icon('check'))
    label.append(radio,chip,el('span','',title))
    swatches.set(name,chip)
    $('backgrounds').append(label)
  }
  const selection=form.elements.background
  const value=()=>selection.value==='custom'?hex.value.toLowerCase():selection.value
  function update() {
    const custom=selection.value==='custom'
    $('customBackground').hidden=hex.disabled=picker.disabled=!custom
    $('resetColor').disabled=selection.value==='original'
    const valid=!custom || /^#[0-9a-f]{6}$/i.test(hex.value)
    hex.setCustomValidity(valid?'':'请输入 # 和六位十六进制颜色值')
    hex.setAttribute('aria-invalid',String(!valid))
    if (valid && custom) picker.value=value()
    const current=valid?value():picker.value
    const dark=previewTheme(form.elements.themeChoice.value,current)==='dark'
    for (const [key,chip] of swatches) {
      chip.style.setProperty('--sample',backgroundColor(key==='custom'?picker.value:key,dark))
    }
    const actual=backgroundColor(current,dark)
    hint.textContent=!valid?'请输入 # 和 6 位色值':current!==actual?'适配'+(dark?'深色':'浅色')+'模式后为 '+actual:''
    hint.classList.toggle('error',!valid)
    changed()
  }
  function select(choice) {
    const custom=choice.startsWith('#')
    selection.value=custom?'custom':choice
    hex.value=picker.value=custom?choice:backgroundColor('sand',document.documentElement.dataset.theme==='dark')
    update()
  }
  $('backgrounds').onchange=update
  for (const radio of form.elements.themeChoice) radio.onchange=update
  picker.oninput=()=>{hex.value=picker.value;update()}
  hex.oninput=()=>{
    if (/^[a-f0-9]{6}$/i.test(hex.value)) hex.value='#'+hex.value
    update()
  }
  $('resetColor').onclick=()=>select('original')
  $('settings').addEventListener('close',()=>{
    if (!$('settings').open) previewTheme(pref.get('theme') || 'system')
  })
  return {select,value}
}

export function preferences(form,changed) {
  const colors=palette(form,changed)
  const history=$('historyDepth'),notifications=$('notifyTasks'),status=$('displayStatus')
  history.oninput=changed
  notifications.onclick=()=>{
    if (notifications.checked && 'Notification' in window && Notification.permission==='default') Notification.requestPermission().catch(()=>{})
  }
  const keys=['themeChoice','viewLog','viewTool','viewHandoff','modelScope']
  // Deliberately exclude prompts, routes, credentials and permissions.
  $('exportPrefs').onclick=()=>{
    if (!history.reportValidity() || !$('colorHex').reportValidity()) return
    const options=Object.fromEntries(keys.map(key=>[key,form.elements[key].value]))
    const data=JSON.stringify({format:'desk-view-1',options,background:colors.value(),history:history.valueAsNumber})
    const link=document.createElement('a')
    link.download='codex-web-preferences.json'
    link.href=URL.createObjectURL(new Blob([data],{type:'application/json'}))
    link.click()
    setTimeout(()=>URL.revokeObjectURL(link.href),2000)
  }
  const file=$('prefFile')
  $('importPrefs').onclick=()=>file.click()
  file.onchange=async()=>{
    const selected=file.files[0]
    file.value=''
    if (!selected) return
    try {
      if (selected.size>8192) throw Error()
      const input=JSON.parse(await selected.text())
      if (input.format!=='desk-view-1' || input.background!==undefined && !validBackground(input.background) || !Number.isInteger(input.history) || input.history<0 || input.history>100 ||
        !keys.every(key=>Array.from(form.elements[key]).some(item=>item.value===input.options[key]))) throw Error()
      for (const key of keys) form.elements[key].value=input.options[key]
      history.value=input.history
      colors.select(input.background ?? backgroundChoice())
      status.textContent='已填入偏好，保存后生效'
    } catch {status.textContent='偏好文件无效，未导入'}
  }
  return {
    reset(){history.value=depth();notifications.checked=enabled();colors.select(backgroundChoice())},
    dirty(){return colors.value()!==backgroundChoice() || history.valueAsNumber!==depth() || notifications.checked!==enabled()},
    save(){
      pref.set('background',colors.value())
      pref.set('notifications',notifications.checked?'on':'off')
      pref.set('history-depth',history.value)
      return !this.dirty()
    }
  }
}

export async function notify(text,toast) {
  if (!enabled()) return
  if (!document.hidden || !('Notification' in window) || Notification.permission!=='granted') return toast(text)
  const options={body:text,tag:'codex-web-tasks'}
  try { new Notification('Codex Web',options) }
  catch {
    try {
      await navigator.serviceWorker.register('/notifications.js')
      await (await navigator.serviceWorker.ready).showNotification('Codex Web',options)
    } catch {toast(text)}
  }
}
