import { $, button, el, messageNode } from './render.js'
import { api } from './api.js'

export function setupHistoryPanel(lock,{confirmChats,historyChanged}) {
  const profile=$('chatProfile')
  const archived=$('archivedChats')
  const search=$('findChats')
  const rows=$('chatRows')
  const more=$('loadChats')
  const all=$('selectChats')
  const move=$('moveChats')
  const remove=$('deleteChats')
  const notice=$('chatNotice')
  const preview=$('chatPreview')
  const selected=new Set()
  let items=[], cursor, request, timer, reading, opener

  function status(text='',error=false) {
    notice.textContent=text
    notice.classList.toggle('danger',error)
  }
  function cancel() {
    clearTimeout(timer)
    request?.abort()
    request=null
    more.disabled=false
  }
  function selection() {
    const count=selected.size
    const total=items.filter(c=>!c.busy).length
    all.disabled=!total
    all.checked=!!count && count===total
    all.indeterminate=!!count && count<total
    $('chatCount').textContent=count ? '已选 '+count : '全选'
    all.title='全选已加载的对话'
    move.textContent=archived.checked?'恢复':'归档'
    move.disabled=remove.disabled=!reading && !count
  }
  function showPreview(item) {
    reading=item
    preview.hidden=$('previewHead').hidden=!item
    $('chatScroll').hidden=$('chatFilters').hidden=$('checkChats').hidden=!!item
    preview.replaceChildren()
    selection()
  }
  function back() {
    if (!reading) return false
    cancel()
    showPreview(null)
    status()
    opener?.focus({preventScroll:true})
    return true
  }
  async function read(item,trigger) {
    cancel()
    opener=trigger
    showPreview(item)
    $('previewTitle').textContent=item.name
    $('backToChats').focus()
    status('正在读取…')
    const controller=request=new AbortController()
    try {
      const {messages}=await api('previewChat',{id:item.id,profile:item.profile,archived:archived.checked},controller.signal)
      if (controller.signal.aborted) return
      status(messages.length?'':'暂无消息')
      preview.project=item.project
      preview.replaceChildren(...messages.map(m=>messageNode(m,item.profile)))
      preview.scrollTop=0
    } catch (e) {
      if (!controller.signal.aborted) status(e.message,true)
    }
  }

  function row(item) {
    const line=el('div','chat-entry')
    const check=el('input')
    check.type='checkbox'
    check.checked=selected.has(item.id)
    check.setAttribute('aria-label','选择 '+item.name)
    check.onchange=()=>{
      if (check.checked) selected.add(item.id)
      else selected.delete(item.id)
      selection()
    }
    const open=el('button','chat-description')
    open.title=item.name
    const date=new Date(item.updated).toLocaleDateString('zh-CN')
    open.append(el('span','',item.name),el('small','',[item.busy?'运行中':item.project?.name || (item.native?'CLI':'仅聊天'),date].join(' · ')))
    open.onclick=()=>read(item,open)
    const action=archived.checked?'restoreChat':'archiveChat'
    const change=button(archived.checked?'restore':'archive',archived.checked?'恢复对话':'归档对话',()=>apply(action,[item]))
    const trash=button('trash','删除对话',()=>apply('deleteChat',[item]))
    change.className='icon-btn'
    trash.className='icon-btn chat-delete'
    check.disabled=open.disabled=change.disabled=trash.disabled=!!item.busy
    line.append(check,open,change,trash)
    return line
  }
  function draw() {
    rows.replaceChildren(...items.map(row))
    if (!items.length) rows.append(el('p','blank',search.value.trim()?'没有匹配的对话':archived.checked?'暂无已归档对话':'暂无对话'))
    more.hidden=!cursor
    selection()
  }
  function reset() {
    cancel()
    items=[]
    cursor=null
    selected.clear()
    showPreview(null)
    opener=null
    rows.replaceChildren()
    more.hidden=true
    status()
  }
  async function load(append=false) {
    if (append) cancel()
    else reset()
    if (!profile.value) return status('请先创建配置。')
    const controller=request=new AbortController()
    status('正在加载…')
    more.disabled=true
    try {
      const result=await api('listChats',{profile:profile.value,archived:archived.checked,
        query:search.value.trim() || undefined,cursor:cursor || undefined},controller.signal)
      if (controller.signal.aborted) return
      const combined=new Map(items.map(item=>[item.id,item]))
      for (const item of result.items) {
        if (item.busy) selected.delete(item.id)
        combined.set(item.id,item)
      }
      items=[...combined.values()].sort((a,b)=>b.updated-a.updated)
      cursor=result.nextCursor
      draw()
      if (!append) $('chatScroll').scrollTop=0
      status()
    } catch (e) {
      if (!controller.signal.aborted) status(e.message,true)
    } finally {
      if (!controller.signal.aborted) more.disabled=false
    }
  }

  function apply(action,targets) {
    if (!targets.length) return
    confirmChats(action,targets,async()=>{
      cancel()
      lock(true)
      const done=new Set()
      let error=''
      try {
        for (let i=0;i<targets.length;i+=60) {
          status('正在处理 '+done.size+' / '+targets.length+'…')
          const batch=targets.slice(i,i+60).map(({id,native})=>({id,native}))
          const {results}=await api('batchChats',{action,profile:profile.value,archived:archived.checked,items:batch})
          for (const result of results) {
            if (result.error) error ||= result.error
            else done.add(result.id)
          }
        }
      } catch (e) { error=e.message }
      finally { lock(false) }
      if (done.size) {
        if (reading) back()
        historyChanged(action,targets.filter(c=>done.has(c.id)))
        items=items.filter(c=>!done.has(c.id))
        for (const id of done) selected.delete(id)
        draw()
      }
      const label={archiveChat:'已归档',restoreChat:'已恢复',deleteChat:'已删除'}[action]
      status(error ? (targets.length-done.size)+' 个对话未完成。'+error : label+' '+done.size+' 个对话',!!error)
    })
  }
  const targets=()=>reading ? [reading] : items.filter(c=>selected.has(c.id))
  move.onclick=()=>apply(archived.checked?'restoreChat':'archiveChat',targets())
  remove.onclick=()=>apply('deleteChat',targets())
  all.onchange=()=>{
    for (const item of items) {
      if (all.checked && !item.busy) selected.add(item.id)
      else selected.delete(item.id)
    }
    draw()
  }
  $('backToChats').onclick=back
  $('reloadChats').onclick=()=>load()
  more.onclick=()=>load(true)
  profile.onchange=$('activeChats').onchange=archived.onchange=()=>load()
  search.oninput=()=>{
    reset()
    timer=setTimeout(()=>load(),250)
  }
  return {back,reset,open(profiles,active) {
    profile.replaceChildren(...profiles.map(p=>new Option(p,p)))
    profile.value=active || profiles[0] || ''
    $('activeChats').checked=true
    search.value=''
    load()
  }}
}
