import { el, icon, button, copyButton, enlarge } from './render.js'
import { defaultOpen } from './storage.js'
import { api } from './api.js'

const state = { inProgress: '进行中', completed: '已完成', failed: '失败', declined: '已拒绝', unknown: '未确认' }
const kinds = { add: '新增', update: '修改', delete: '删除' }

function fileRow(file) {
  const row = el('div', 'file-row')
  if (file.kind === 'hidden') {
    row.append('已隐藏文件路径')
    return row
  }
  const name = file.to ? file.path + ' → ' + file.to : file.path
  row.append(el('span', '', file.to ? '移动' : kinds[file.kind]), el('bdi', '', name))
  if (file.added) row.append(el('span', 'added', '+' + file.added))
  if (file.removed) row.append(el('span', 'removed', '−' + file.removed))
  return row
}

function browserResult(content,{output,screenshot}) {
  let result
  try { result=JSON.parse(output) } catch {}
  if (screenshot) {
    const zoom=el('button','preview-zoom')
    const image=el('img')
    image.alt='浏览器验证截图'
    image.onload=()=>{
      if (content.previousElementSibling===document.activeElement) zoom.scrollIntoView({block:'nearest'})
    }
    image.src=screenshot
    zoom.title='放大截图'
    zoom.setAttribute('aria-label',zoom.title)
    zoom.append(image)
    zoom.onclick=()=>enlarge(image)
    const quote=button('plus','引用这张截图',()=> {
      quote.dispatchEvent(new CustomEvent('attach-screenshot',{bubbles:true,detail:screenshot}))
    },'引用截图')
    quote.className='link-btn quote-image'
    content.append(zoom,quote)
  }
  if (!result?.graphics || !Array.isArray(result.viewport)) {
    content.append(el('p','error',output || '没有可显示的验证结果。'))
    return
  }
  const bar=el('div','detail-toolbar preview-stats')
  bar.append(el('b','',result.viewport.join(' × ')))
  for (const [name,ok] of [['Canvas',result.graphics.canvas2d],['WebGL 2',result.graphics.webgl2]]) {
    const badge=el('span',ok?'passed':'danger')
    badge.append(icon(ok?'check':'alert'),name)
    bar.append(badge)
  }
  if (result.overflowX) bar.append(el('span','danger','横向溢出'))
  const report=JSON.stringify(result,null,2)
  bar.append(copyButton(report,'复制报告'))
  content.append(bar)
  if (result.failure) content.append(el('p','error',result.failure))
  if (Array.isArray(result.elements) && result.elements.length) {
    const layout=el('details','preview-report')
    layout.append(el('summary','','布局 · '+result.elements.length+' 项'))
    for (const item of result.elements) {
      const size=item.error || (!item.count?'未找到':!item.visible?'不可见':item.width+' × '+item.height+'　('+item.x+', '+item.y+')')
      const row=el('div','preview-element')
      row.append(el('code','',item.selector),el('span',!item.visible || item.overflowX?'danger':'',size+(item.overflowX?' · 横向溢出':'')))
      layout.append(row)
    }
    content.append(layout)
  }
  if (result.diagnostics?.length) {
    const issues=el('details','preview-issues')
    issues.append(el('summary','', '控制台 · '+result.diagnostics.length+' 条'),
      el('pre','detail-text',result.diagnostics.map(d=>d.level+' · '+d.text).join('\n')))
    content.append(issues)
  }
  const details=el('details','preview-report')
  details.append(el('summary','','查看验证报告'),el('pre','detail-text',report))
  content.append(details)
}

function textBlock(label,text,patch=false) {
  const block=el('section','log-block')
  const bar=el('div','detail-toolbar',label)
  bar.append(copyButton(text,'复制'+label))
  const pre=el('pre','detail-text')
  pre.tabIndex=0
  pre.setAttribute('aria-label',label)
  if (patch) {
    // Text nodes only. Keep the original newlines and copy the unstyled diff.
    const lines=text.split('\n')
    if (lines.length<=3000) {
      const nodes=document.createDocumentFragment()
      for (const [i,line] of lines.entries()) {
        const mark=line.startsWith('+')?'plus':line.startsWith('-')?'minus':line.startsWith('@@')?'range':''
        nodes.append(el('span',mark,line+(i===lines.length-1?'':'\n')))
      }
      pre.classList.add('log-diff')
      pre.append(nodes)
    } else pre.textContent=text
  } else pre.textContent=text
  block.append(bar,pre)
  return block
}

function stepNode(step,status,chat,open) {
  const row=el('li','log-step is-'+status)
  const command=step.kind==='command',browser=step.kind==='browser'
  const file=step.kind==='patch' && step.total===1 && step.files[0]?.path ? step.files[0] : null
  const label=file ? file.to?'移动':kinds[file.kind] : command || browser ? step.label : '文件变更'+(step.total?' · '+step.total:'')
  const head=el(step.detailId?'summary':'div','step-head')
  const glyph=el('span','step-glyph')
  glyph.append(icon(browser?'browser':command?'terminal':'edit'))
  const description=el('span','step-description')
  description.append(el('b','',label))
  if (file) {
    const path=el('bdi','',file.to?file.path+' → '+file.to:file.path)
    path.title=path.textContent
    description.append(path)
  }
  head.append(glyph,description)
  const meta=el('span','step-meta')
  if (file?.added) meta.append(el('span','added','+'+file.added))
  if (file?.removed) meta.append(el('span','removed','−'+file.removed))
  if (step.duration>0) {
    const ms=step.duration
    meta.append(el('span','duration',ms<1000 ? ms+' ms' : ms<60000 ? (ms/1000).toFixed(1)+' s' :
      Math.floor(ms/60000)+' 分 '+Math.floor(ms%60000/1000)+' 秒'))
  }
  const badge=el('span','state '+status)
  if (status==='completed') {
    badge.title=state.completed
    badge.append(icon('check'),el('span','log-sr',state.completed))
  } else {
    if (command && step.exitCode!=null && step.exitCode!==0) badge.append(el('span','exit','退出码 '+step.exitCode))
    badge.append(el('span','',step.reason || state[status] || state.unknown))
  }
  meta.append(badge)
  head.append(meta)
  if (step.detailId) {
    head.append(icon('chevron'))
    const panel=el('details','tool-detail')
    panel.dataset.view='tool'
    const content=el('div','tool-content')
    panel.append(head,content)
    let loaded=false
    async function load() {
      if (!panel.open || loaded || !panel.isConnected || !panel.closest('.work-log')?.open) return
      loaded=true
      content.replaceChildren(el('p','muted','读取详情…'))
      try {
        const result=await api('detail',{id:chat.id,profile:chat.profile,detailId:step.detailId})
        content.replaceChildren()
        if (browser) return browserResult(content,result)
        if (result.command) content.append(textBlock('命令',result.command))
        if (result.output) content.append(textBlock('输出',result.output))
        if (result.paths) content.append(textBlock('全部文件路径',result.paths))
        if (result.patch) content.append(textBlock('文件差异',result.patch,true))
        if (command && !result.output) content.append(el('p','muted',status==='inProgress'
          ? '命令执行中，完成后显示输出。' : 'CLI 未返回可显示的输出。'))
      } catch (e) {
        content.replaceChildren(el('p','error',e.message))
        loaded=false
      }
    }
    panel.ontoggle=load
    panel.open=open ?? defaultOpen('tool')
    row.append(panel)
  } else row.append(head)
  if (step.kind==='patch' && !file) {
    for (const item of step.files) row.append(fileRow(item))
    if (step.hasFileList) {
      const all=el('button','link-btn file-row','查看全部 '+step.total+' 个文件路径')
      all.type='button'
      all.onclick=()=>{
        const panel=row.querySelector('.tool-detail')
        panel.open=true
        panel.querySelector('summary').scrollIntoView({block:'nearest'})
      }
      row.append(all)
    } else if (step.total>step.files.length) row.append(el('div','file-row','另有 '+(step.total-step.files.length)+' 个文件'))
  }
  return row
}

const issue=status=>['failed','declined','unknown'].includes(status)

// Retain the actual detail elements when a log moves or a turn ends. An
// expanding window must not refetch all the outputs on every new tool event.
export function workLog(node,answer,chat,running=false) {
  const panel=el('details','work-log')
  const heading=el('summary')
  const title=el('strong','','执行记录')
  const counts=el('span','log-counts')
  const list=el('ol')
  list.setAttribute('aria-label','工具执行步骤')
  const filters=el('div','log-filters')
  filters.setAttribute('role','group')
  filters.setAttribute('aria-label','筛选执行步骤')
  let filter='all',visible=80,following=true
  const buttons={}
  const rows=new Map(),opened=new Map(),retained=new Map()
  for (const [key,label] of Object.entries({all:'全部',command:'命令',patch:'文件',browser:'浏览器',issue:'异常'})) {
    const choice=buttons[key]=el('button','',label)
    choice.type='button'
    choice.dataset.kind=key
    choice.onclick=()=>{
      if (filter===key) return
      filter=key
      visible=80
      following=true
      update()
    }
    filters.append(choice)
  }
  const latest=button('down','跳到最新步骤',()=>{
    following=true
    list.scrollTop=list.scrollHeight
    latest.hidden=true
    list.focus({preventScroll:true})
  },'最新')
  latest.hidden=true
  latest.className='log-latest'
  filters.append(latest)
  const more=el('button','text-btn')
  more.type='button'
  more.onclick=()=>{
    const height=list.scrollHeight
    const top=list.scrollTop
    visible+=80
    update()
    list.scrollTop=top+list.scrollHeight-height
  }
  heading.append(icon('list'),title,counts,icon('chevron'))
  panel.dataset.view='log'
  panel.append(heading,filters,more,list)
  list.onscroll=()=>{
    following=list.scrollHeight-list.scrollTop-list.clientHeight<36
    latest.hidden=following || filters.classList.contains('compact')
  }
  panel.ontoggle=()=>{
    if (!panel.open) return
    for (const detail of list.querySelectorAll('.tool-detail[open]')) detail.ontoggle()
    if (following) list.scrollTop=list.scrollHeight
  }
  function update(live=running) {
    running=live
    const steps=answer.steps
    if (!steps?.length) return
    const auto=running || steps.length<=3
    panel.dataset.auto=String(auto)
    if (!panel.parentNode) {
      panel.open=defaultOpen('log',auto)
      node.querySelector('.body').before(panel)
    }
    const total={all:0,command:0,patch:0,browser:0,issue:0}
    let active=0
    const entries=[]
    for (const [index,step] of steps.entries()) {
      if (!step) continue
      const status=!live && step.status==='inProgress'?'unknown':step.status
      total.all++
      total[step.kind]++
      if (issue(status)) total.issue++
      if (status==='inProgress') active++
      entries.push({index,step,status})
    }
    if (!total[filter]) filter='all'
    title.textContent=active?'正在执行':'执行记录'
    panel.classList.toggle('has-issues',total.issue>0)
    counts.textContent=[
      total.command && total.command+' 条命令',total.patch && total.patch+' 次文件变更',
      total.browser && total.browser+' 次浏览器验证',total.issue && total.issue+' 步未完成'
    ].filter(Boolean).join(' · ')
    filters.hidden=total.all<2 || total.all<8 && !total.issue
    filters.classList.toggle('compact',total.all<8)
    latest.hidden=following || total.all<8
    list.tabIndex=total.all>=8?0:-1
    for (const [key,b] of Object.entries(buttons)) {
      b.hidden=!total[key] || total.all<8 && !['all','issue'].includes(key)
      b.setAttribute('aria-pressed',String(filter===key))
    }
    const matched=entries.filter(({step,status})=>filter==='all' || step.kind===filter || filter==='issue' && issue(status))
    let offset=Math.max(0,matched.length-visible)
    // Keep older steps in place while someone reads an output or selects text.
    if (!following && list.firstElementChild) {
      const first=matched.findIndex(item=>item.index===Number(list.firstElementChild.dataset.index))
      if (first>=0 && first<offset) {
        offset=first
        visible=matched.length-first
      }
    }
    more.hidden=!offset
    more.textContent='查看更早的步骤（还有 '+offset+' 步）'
    const window=matched.slice(offset)
    const keep=new Set(window.map(item=>item.index))
    for (const [index,{row}] of rows) {
      if (keep.has(index)) continue
      const detail=row.querySelector('details')
      if (detail) opened.set(index,detail.open)
      if (detail?.open) {
        retained.set(index,rows.get(index))
        if (retained.size>80) retained.delete(retained.keys().next().value)
      }
      row.remove()
      rows.delete(index)
    }
    for (const [i,{index,step,status}] of window.entries()) {
      const old=rows.get(index)
      if (old?.step===step && old.status===status) continue
      const detail=old?.row.querySelector('details')
      const focused=old?.row.contains(document.activeElement)
      const prior=retained.get(index)
      retained.delete(index)
      const row=prior?.step===step && prior.status===status ? prior.row :
        stepNode(step,status,chat,detail?.open ?? opened.get(index))
      row.dataset.index=index
      if (old) old.row.replaceWith(row)
      else list.insertBefore(row,list.children[i] || null)
      if (focused) row.querySelector('summary')?.focus({preventScroll:true})
      rows.set(index,{step,status,row})
    }
    if (following && panel.open) list.scrollTop=list.scrollHeight
    return panel
  }
  return update
}
