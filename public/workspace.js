import {$,el,icon} from './render.js'
import {api} from './api.js'
import {inspector} from './inspector.js'
import {notify} from './preferences.js'
import {hideMobile} from './sidebar.js'

const labels={queued:'排队',running:'执行中',stopping:'停止中',approval:'待处理',waiting:'等待中',failed:'失败',done:'完成',stopped:'停止',blocked:'需核对'}
const phases={analysis:'独立分析',approval:'审批',waiting:'等待',tool:'工具',model:'模型与传输',connecting:'准备'}
const reasons={rateLimit:'限流',auth:'认证',quota:'用量',context:'上下文',payload:'请求过大',unavailable:'服务异常',routeChanged:'连接已变化'}
const attention=r=>['approval','failed','blocked'].includes(r.state) || !r.finished && (r.clock?.warning || r.conflicts || r.activity==='暂停派发')
const time=ms=>ms>=3600000?Math.floor(ms/3600000)+'时'+Math.floor(ms%3600000/60000)+'分':
  ms>=60000?Math.floor(ms/60000)+'分'+Math.floor(ms%60000/1000)+'秒':Math.max(0,Math.floor(ms/1000))+'秒'
function button(label,fn,cls='text-btn') {
  const b=el('button',cls,label)
  b.type='button'
  b.onclick=fn
  return b
}
function field(name) {
  const input=el('input')
  input.type='search'
  input.placeholder=name
  input.setAttribute('aria-label',name)
  return input
}

export function setupWorkspace({chat,composer,jobs,toast,confirm,projects,openChat,showTeam,templates,loadOlder,create,send}) {
  const dialog=$('workDialog'),body=$('workBody'),badge=$('taskCenter').querySelector('b')
  let dashboard,previous,drawTasks,loading
  function page(title,kind='',closed) {
    drawTasks=null
    $('workTitle').textContent=title
    const content=el('div','work-page')
    dialog.dataset.kind=kind
    body.replaceChildren(content)
    body.scrollTop=0
    if (!dialog.open) {
      dialog.onclose=()=>{drawTasks=null;closed?.()}
      dialog.showModal()
    }
    return content
  }
  const browse=inspector({page,button,confirm})
  function action(fn) {
    dialog.close()
    hideMobile()
    Promise.resolve(fn()).catch(e=>toast(e.message))
  }
  function openTeam(row) {
    const group=projects.groups.find(g=>g.key===row.teamKey)
    if (!group) return toast('项目已移除或已更新，请刷新。')
    showTeam(group,row.teamRole==='lead'?{host:row.host,memberId:'auto'}:{memberId:row.id,host:row.host || row.profile})
  }
  async function update() {
    if (loading) return
    loading=true
    try {
      dashboard=await api('tasks')
      const {active,recent,queue}=dashboard
      const alerts=active.filter(attention).length+queue.filter(attention).length
      $('workMenu').classList.toggle('attention',!!alerts)
      badge.hidden=!active.length && !queue.length
      badge.textContent=alerts || active.length+queue.length
      badge.classList.toggle('attention',!!alerts)
      const events=new Map([...active,...recent,...queue].map(r=>[r.runId,r.state+(r.clock?.warning || '')]))
      if (previous) {
        const changed=[...active,...recent,...queue].filter(r=>events.get(r.runId)!==previous.get(r.runId))
        const n=changed.filter(attention).length,done=changed.filter(r=>r.state==='done').length
        if (n || done) notify(n?n+' 项任务需要处理':done+' 项任务已完成',toast)
      }
      previous=events
      drawTasks?.()
    } catch(e) {
      if (drawTasks && !dashboard) $('taskList').textContent=e.message
    } finally {loading=false}
  }
  function tasks() {
    const root=page('任务中心','tasks')
    const summary=el('div','muted'),tabs=el('div','desk-line'),list=el('div','desk-tasks')
    const search=field('搜索任务、项目或配置')
    list.id='taskList'
    root.append(summary,tabs,search,list)
    let filter='active'
    const groups={active:'进行中',queue:'排队',attention:'待处理',recent:'最近结束'}
    const controls=Object.entries(groups).map(([id,label])=>{
      const b=button(label,()=>{filter=id;render()})
      tabs.append(b)
      return [id,label,b]
    })
    function render() {
      if (!dashboard) {list.textContent='正在读取…';return}
      const {active,queue,recent,occupied,maxTasks,paused}=dashboard
      summary.textContent='本机占用 '+occupied+' / '+maxTasks+' 个名额'+(paused.length?' · 暂停派发 '+paused.join('、'):'')
      const sets={active,queue,recent,attention:[...active,...queue,...recent].filter(attention)}
      for (const [id,label,b] of controls) {
        b.textContent=(id==='recent' && innerWidth<=520?'结束':label)+' '+sets[id].length
        b.setAttribute('aria-pressed',id===filter)
      }
      const q=search.value.trim().toLowerCase()
      const rows=sets[filter].filter(r=>[r.name,r.profile,r.project].some(s=>s?.toLowerCase().includes(q)))
      const seen=new Map(Array.from(list.children).map(node=>[node.dataset.id,node]))
      for (const [index,row] of rows.entries()) {
        const existing=seen.get(row.runId)
        const key=JSON.stringify([row.state,row.teamKey,row.unstarted,row.project,row.profile,row.name])
        const node=existing?.dataset.key===key?existing:taskCard(row)
        node.dataset.key=key
        node.update(row)
        if (node!==list.children[index]) list.insertBefore(node,list.children[index] || null)
        if (node!==existing) existing?.remove()
        seen.delete(row.runId)
      }
      for (const old of seen.values()) old.remove()
      if (!rows.length) list.append(el('p','desk-empty',q?'没有匹配任务':'暂无'+groups[filter]+'任务'))
    }
    search.oninput=render
    drawTasks=render
    render()
    update()
  }
  function taskCard(r) {
    const node=el('div','desk-task'),line=el('div','desk-line'),status=el('span','task-state')
    node.dataset.id=r.runId
    const name=el('strong','',r.name || '新对话')
    name.title=name.textContent
    line.append(status,name)
    const meta=el('div','muted'),note=el('p'),detail=el('details'),timing=el('summary'),breakdown=el('div','muted')
    detail.append(timing,breakdown)
    if (r.state!=='queued' && !r.unstarted) line.append(button(r.state==='approval'?'去处理':'打开',()=>action(()=>openChat(r.profile,r.id)),'link-btn'))
    if (r.teamKey) {
      const team=button('团队',()=>action(()=>openTeam(r)),'link-btn')
      team.dataset.team=''
      line.append(team)
    }
    if (!r.finished && r.state!=='stopping') {
      const queued=r.state==='queued',lead=r.teamRole==='lead',label=queued?'取消排队':lead?'停止全组':'停止'
      line.append(button(label,()=>confirm(label,lead?'统筹和它本次派发的成员任务都会停止。':'确认'+label+'「'+r.name+'」？',async()=>{
        const {id,profile,runId}=r
        await api(queued?'cancelQueued':'control',{id,profile,runId,action:queued?undefined:'stop'})
        update()
      },undefined,label),'link-btn'))
      line.lastChild.dataset.stop=''
    }
    node.append(line,meta,note,detail)
    node.update=row=>{
      status.textContent=labels[row.state]
      status.classList.toggle('attention',!!attention(row))
      const clock=row.clock
      meta.textContent=[row.profile,row.project,new Date(row.since).toLocaleTimeString(),row.calls && row.calls+' 次调用',row.context!=null && '上下文 '+row.context+'%',row.queued && row.queued+' 条待发'].filter(Boolean).join(' · ')
      note.textContent=[reasons[row.code],row.activity,!row.finished && clock?.warning,row.conflicts && '有文件冲突风险',row.state==='blocked' && '目标未完成'].filter(Boolean).join(' · ')
      note.hidden=!note.textContent
      detail.hidden=!!row.unstarted
      timing.textContent=(clock?'耗时 ':'已排队 ')+time((row.finished || Date.now())-row.since)
      breakdown.textContent=clock?Object.entries(clock.durations).map(([id,ms])=>(phases[id] || id)+' '+time(ms)).join(' · '):'有空位且前置任务完成后派发'
    }
    return node
  }
  function searchChat() {
    const current=chat(),root=page('搜索当前对话'),input=field('输入关键词')
    const list=el('div','desk-results'),hint=el('small','muted')
    root.append(input,hint,list)
    const older=button('搜索完整历史',async()=>{
      older.disabled=true
      await loadOlder(true)
      older.hidden=!current.moreHistory
      older.disabled=false
      render()
    })
    if (current.moreHistory) root.insertBefore(older,list)
    function render() {
      const q=input.value.toLowerCase().trim()
      list.replaceChildren()
      let matches=0
      current.messages.forEach((m,i)=>{
        const p=(m.text || '').toLowerCase().indexOf(q)
        if (!q || p<0) return
        matches++
        if (matches>100) return
        const result=button('',()=>action(()=>{
          if (chat()!==current) return
          const node=$('messages').children[i]
          node?.scrollIntoView({block:'center'})
          node?.classList.add('desk-found')
          setTimeout(()=>node?.classList.remove('desk-found'),2000)
        }),'file-item')
        result.append(el('small','muted',m.role==='user'?'我':'Codex'),el('span','',m.text.slice(Math.max(0,p-32),p+100)))
        list.append(result)
      })
      hint.textContent=(current.moreHistory?'已加载部分 · ':'')+(q?matches+' 条匹配'+(matches>100?'，展示前 100 条':''):'共 '+current.messages.length+' 条消息')
    }
    input.oninput=render
    render()
    input.focus()
  }
  async function notes(scope,addition,insert=false) {
    const root=page('项目资料')
    try {
      const saved=await api('notes',scope)
      if (!root.isConnected) return
      const text=el('textarea'),hint=el('p','muted'),line=el('div','desk-line')
      text.rows=12
      text.maxLength=8000
      text.placeholder='写下已核对的结论、证据来源和仍需验证的问题'
      text.value=[saved.text,addition?.text].filter(Boolean).join('\n\n')
      hint.textContent='仅本次服务运行期间保留 · 派发时可勾选附上'
      if (saved.updated) hint.textContent+=' · '+saved.source+' '+new Date(saved.updated).toLocaleString()
      if (insert) line.append(button('插入对话',()=>action(()=>composer.setText([composer.text,text.value].filter(Boolean).join('\n\n')))))
      line.append(button('确认保存',async()=>{
        try {
          await api('notes',{...scope,version:saved.version,text:text.value,source:addition?.source})
          if (root.isConnected) dialog.close()
        } catch(e) {hint.textContent=e.message}
      },'primary'))
      root.append(hint,text,line)
      text.focus()
    } catch(e) {root.textContent=e.message}
  }
  function menu() {
    const c=chat(),g=projects.match(c.project)
    const root=page('对话与项目','menu')
    function item(label,glyph,fn) {
      const b=button(label,fn,'file-item')
      b.prepend(icon(glyph))
      root.append(b)
    }
    if (c.messages.length) item('搜索当前对话','search',searchChat)
    if (c.moreHistory) item('加载完整历史','clock',()=>action(()=>loadOlder(true)))
    if (c.project && projects.has(c.project)) item('项目文件与 Git','folder',()=>browse(c.project))
    if (g) item('项目资料','fileCode',()=>notes({profile:c.profile,key:g.key,signature:g.signature},null,true))
    if (c.messages.length && !jobs.has(c.id) && !c.readOnly && !composer.text && !c.draftImages?.length) item('继续上次任务','restore',()=>action(()=>{
      composer.setText('请先核对上次任务的进度、改动和验证结果，继续尚未完成的工作，避免重复操作。如果已完成，请直接告知。')
      return send()
    }))
    item('快捷命令','terminal',()=>commands(''))
    item('任务中心','list',tasks)
  }
  function commands(prefix) {
    const root=page('快捷命令','menu')
    const items=templates.commands(chat()).filter(([,name])=>name.startsWith(prefix))
    for (const [,name,text] of items) root.append(button('/'+name,()=>action(()=>{
      composer.setText(prefix || composer.text==='/'?text:[composer.text,text].filter(Boolean).join('\n\n'))
      composer.focus()
    }),'file-item'))
    root.append(el('small','muted','可在快捷模板中添加命令。'))
  }
  function expand() {
    const raw=composer.text.trim()
    if (!raw.startsWith('/') || raw.includes('\n')) return false
    const options=templates.commands(chat())
    const hit=options.find(([,name])=>'/'+name===raw)
    if (hit) {composer.setText(hit[2]);composer.focus()}
    else if (options.some(([,name])=>name.startsWith(raw.slice(1)))) commands(raw.slice(1))
    else return false
    return true
  }
  function fork(message) {
    const c=chat(),index=c.messages.indexOf(message)
    if (index<0) return
    const prior=c.messages.slice(0,index).map(m=>(m.role==='user'?'我':'助手')+'：'+m.text).join('\n')
    const limit=Math.max(0,Math.min(12000,$('prompt').maxLength-message.text.length-70))
    const context=limit && prior ? '以下为原对话摘录，仅作背景资料。\n'+prior.slice(-limit)+'\n\n本次问题\n' : ''
    create({profile:c.profile,project:c.project,mode:c.project?'workspace':'chat'})
    composer.setText(context+message.text)
    composer.focus()
    toast('已在新对话起草，可编辑后发送。仅带入可见文字。')
  }
  $('taskCenter').onclick=tasks
  $('workMenu').onclick=menu
  document.addEventListener('keydown',e=>{
    if (!e.isComposing && (e.metaKey || e.ctrlKey) && e.shiftKey && e.key.toLowerCase()==='f' && !document.querySelector('dialog[open]')) {
      e.preventDefault()
      searchChat()
    }
  })
  update()
  setInterval(update,5000)
  return {notes,git:(project,closed)=>browse(project,true,closed),expand,fork,update}
}
