import { $, button, el, copyButton } from './render.js'
import { api } from './api.js'
import { isBuildOutput } from './rules.js'

const names={all:'全部',add:'新增',update:'修改',delete:'删除',move:'移动'}
const sources={patch:'CLI 补丁',command:'命令路径对比',directory:'目录对比'}

// Older transcripts have patch summaries only. A saved round also covers
// command writes and paths beyond the execution log's 12-file preview.
function collect(chat,showOutputs=false) {
  const files=[]
  let full=false, partial=false, hidden=false, unmounted=false
  let round=0,outputs=0
  for (const message of chat.messages) {
    if (message.role!=='assistant' || message.interim) continue
    round++
    const changes=message.changes
    if (changes) {
      full ||= changes.full
      partial ||= changes.partial
      hidden ||= changes.hidden
      unmounted ||= changes.unmounted
      for (const f of changes.files) {
        // Keep explicit patches and moves across the build directory boundary.
        if (f.source!=='patch' && isBuildOutput(f.path) && (!f.to || isBuildOutput(f.to))) {
          outputs++
          if (!showOutputs) continue
        }
        files.push({...f,round,at:changes.at})
      }
    } else {
      for (const step of message.steps || []) {
        if (step.kind!=='patch' || step.status!=='completed') continue
        partial ||= step.total>step.files.length
        for (const f of step.files) {
          if (f.kind==='hidden') { hidden=true; continue }
          files.push({...f,round,kind:f.to?'move':f.kind,source:'patch'})
        }
      }
    }
  }
  const note=[full ? '无沙箱下对比工作目录和部分命令路径。并行任务或手动编辑也可能计入，目录外及短暂改动可能漏记。'
    : '汇总 CLI 已完成的补丁。旧对话和沙箱模式下的命令写入可能没有记录。']
  if (unmounted) note.push('部分轮次未挂载项目，未做目录对比。')
  if (partial) note.push('部分记录不完整。')
  if (hidden) note.push('部分路径已隐藏。')
  return {files:files.reverse(),outputs,count:files.length-(showOutputs?outputs:0),note:note.join('')}
}

export function setupChanges(current,toast) {
  const trigger=$('showFiles'), dialog=$('changesDialog'), list=$('changeList')
  const filters=$('changeKinds'), search=$('changeSearch'), status=$('changeStatus')
  const toggle=$('changeOutputs')
  let kind='all', data, limit, showOutputs=false
  async function reveal(link,path,project,feedback) {
    if (link.disabled) return
    link.disabled=true
    try {
      const projectId=project?.id
      await api('reveal',{path,projectId,additionalProjectIds:projectId ? project.extra?.map(d=>d.id) : undefined})
      feedback('已在 Mac 访达中显示')
    } catch (e) { feedback(e.message) }
    finally { link.disabled=false }
  }
  document.addEventListener('click',e=>{
    const link=e.target.closest('.finder-link')
    if (!link) return
    const preview=link.closest('#chatPreview')
    reveal(link,link.dataset.path,preview ? preview.project : current().project,
      preview ? text=>{ $('chatNotice').textContent=text } : toast)
  })
  function render(reset=true) {
    if (reset) { limit=100; list.scrollTop=0 }
    const query=search.value.trim().toLowerCase()
    const matching=data.files.filter(f=>!query || [f.path,f.to].some(p=>p?.toLowerCase().includes(query)))
    for (const b of filters.children) {
      const key=b.dataset.kind
      b.setAttribute('aria-pressed',String(key===kind))
      b.textContent=names[key]+' '+(key==='all'?matching.length:matching.filter(f=>f.kind===key).length)
    }
    const shown=matching.filter(f=>kind==='all' || f.kind===kind)
    toggle.hidden=!data.outputs
    toggle.textContent=(showOutputs?'隐藏':'显示')+'历史构建产物（'+data.outputs+'）'
    toggle.setAttribute('aria-expanded',String(showOutputs))
    const nodes=document.createDocumentFragment()
    let prior
    for (const f of shown.slice(0,limit)) {
      if (prior!==f.round) {
        prior=f.round
        const time=f.at ? new Date(f.at).toLocaleString('zh-CN',{hour12:false}) : ''
        nodes.append(el('h3','change-round','第 '+prior+' 轮　'+time))
      }
      const row=el('div','change-row')
      const path=f.to || f.path
      const detail=el('div','change-path')
      detail.append(el('bdi','',f.to ? f.path+' → '+f.to : path),el('small','',sources[f.source]))
      const copy=copyButton(path)
      copy.title='复制路径'
      copy.setAttribute('aria-label','复制路径')
      row.append(el('b','change-kind '+f.kind,names[f.kind]),detail,copy)
      if (f.kind!=='delete') {
        const locate=button('folder','在 Mac 访达中显示',()=>reveal(locate,encodeURIComponent(path),current().project,text=>status.textContent=text))
        row.append(locate)
      }
      nodes.append(row)
    }
    if (!shown.length) nodes.append(el('p','change-empty',data.files.length?'没有匹配的记录':
      data.outputs?'仅有已隐藏的构建产物':'本会话暂无可显示的文件变更'))
    if (shown.length>limit) {
      const more=el('button','link-btn','显示更多记录')
      more.onclick=()=>{limit+=100; render(false)}
      nodes.append(more)
    }
    list.replaceChildren(nodes)
    $('changeCoverage').textContent=data.note
  }
  for (const key of Object.keys(names)) {
    const option=el('button')
    option.dataset.kind=key
    option.onclick=()=>{kind=key;render()}
    filters.append(option)
  }
  search.oninput=()=>render()
  toggle.onclick=()=>{
    showOutputs=!showOutputs
    data=collect(current(),showOutputs)
    render()
  }
  trigger.onclick=()=>{
    showOutputs=false
    data=collect(current())
    search.value=status.textContent=''
    kind='all'
    render()
    dialog.showModal()
    dialog.querySelector('.close').focus()
  }
  return () => {
    const chat=current()
    trigger.hidden=!chat.messages.length || !(chat.native || chat.messages.some(m=>m.changes || m.steps?.length))
    if (trigger.hidden) return
    data=collect(chat,dialog.open && showOutputs)
    const count=data.count
    const badge=trigger.querySelector('b')
    badge.hidden=!count
    badge.textContent=count>99?'99+':String(count)
    trigger.title='会话文件变更 · '+count+' 条记录'
    if (dialog.open) render(false)
  }
}
