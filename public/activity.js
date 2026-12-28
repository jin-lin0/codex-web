import { el, icon, button, copyButton } from './render.js'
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

function enlarge(image) {
  const modal=el('dialog','screenshot-dialog')
  modal.setAttribute('aria-label','浏览器截图')
  const bar=el('div','dialog-title')
  const close=button('x','关闭',()=>modal.close())
  close.className='icon-btn'
  const download=el('a','outline','下载截图')
  download.href=image.src
  download.download='preview.jpg'
  bar.append(el('h2','','浏览器截图'),download,close)
  const picture=image.cloneNode()
  picture.onclick=()=>modal.classList.toggle('original')
  modal.append(bar,picture)
  modal.onclose=()=>{
    modal.remove()
    const trigger=image.closest('.preview-zoom')
    if (trigger?.isConnected) {
      trigger.focus({preventScroll:true})
      trigger.scrollIntoView({block:'nearest'})
    }
  }
  document.body.append(modal)
  modal.showModal()
  close.focus()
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
    content.append(zoom)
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

function stepNode(step, running, chat, open) {
  const row = el('li')
  const command = step.kind === 'command'
  const browser = step.kind === 'browser'
  const status = !running && step.status === 'inProgress' ? 'unknown' : step.status
  const head = el(step.detailId ? 'summary' : 'div', 'step-head')
  head.append(icon(browser ? 'browser' : command ? 'terminal' : 'edit'),
    el('b', '', command || browser ? step.label : '文件变更' + (step.total ? ' · ' + step.total : '')))
  if (step.duration != null) {
    head.append(el('span', 'duration', step.duration < 1000 ? step.duration + ' ms' : (step.duration / 1000).toFixed(1) + ' s'))
  }
  if (command && step.exitCode != null && step.exitCode !== 0) {
    head.append(el('span', 'exit', '退出码 ' + step.exitCode))
  }
  head.append(el('span', 'state ' + status, step.reason || state[status] || state.unknown))
  if (step.detailId) {
    head.append(icon('chevron'))
    const panel=el('details','tool-detail')
    panel.dataset.view='tool'
    panel.append(head)
    const content=el('div','tool-content')
    panel.append(content)
    let loaded=false
    panel.ontoggle=async ()=>{
      if (!panel.open || loaded || !panel.isConnected) return
      loaded=true
      content.replaceChildren(el('p','muted','读取详情…'))
      try {
        const result=await api('detail',{id:chat.id,profile:chat.profile,detailId:step.detailId})
        content.replaceChildren()
        if (browser) return browserResult(content,result)
        for (const [label,text] of [['命令',result.command],['输出',result.output],['文件变更',result.patch]]) {
          if (!text) continue
          const bar=el('div','detail-toolbar',label)
          bar.append(copyButton(text,'复制'+label))
          content.append(bar,el('pre','detail-text',text))
        }
        if (command && !result.output) content.append(el('p','muted',status==='inProgress'
          ? '命令执行中，完成后显示输出。' : 'CLI 未返回可显示的输出。'))
      } catch (e) {
        content.replaceChildren(el('p','error',e.message))
        loaded=false
      }
    }
    panel.open = open ?? defaultOpen('tool')
    row.append(panel)
  } else row.append(head)
  if (step.kind==='patch') {
    for (const file of step.files) row.append(fileRow(file))
    if (step.total > step.files.length) row.append(el('div', 'file-row', '另有 ' + (step.total - step.files.length) + ' 个文件'))
  }
  return row
}

// Keep disclosure state, text selection and focus while streaming updates arrive.
export function workLog(node, answer, chat, running = false, expanded, previousRows) {
  const panel = el('details', 'work-log')
  const heading = el('summary')
  const title = el('span')
  const list = el('ol')
  heading.append(icon('list'), title, icon('chevron'))
  panel.dataset.view='log'
  panel.append(heading, list)
  const more = el('button','text-btn')
  let visible = Math.max(80,previousRows?.size||0), offset = 0
  const opened = previousRows || new Map()
  const previous = []
  more.onclick = ()=>{ visible += 80; update() }
  panel.insertBefore(more,list)
  function update() {
    const steps = answer.steps
    if (!steps?.length) return
    if (!panel.parentNode) {
      panel.dataset.auto = String(running || steps.length <= 3)
      panel.open = expanded ?? defaultOpen('log',running || steps.length <= 3)
      node.querySelector('.body').before(panel)
    }
    const start = Math.max(0,steps.length-visible)
    more.hidden = !start
    more.textContent = '查看更早的步骤（还有 '+start+' 步）'
    if (start !== offset) {
      for (const row of list.children) {
        const detail=row.querySelector('details')
        if (detail) opened.set(Number(row.dataset.index),detail.open)
      }
      offset = start
      list.start = start+1
      list.replaceChildren()
      previous.length = 0
    }
    const following = list.scrollHeight - list.scrollTop - list.clientHeight < 48
    let commands = 0, patches = 0, previews = 0, failed = 0, changed = false
    for (const [index, step] of steps.entries()) {
      if (step.kind === 'command') commands++
      if (step.kind === 'patch') patches++
      if (step.kind === 'browser') previews++
      if (['failed', 'declined', 'unknown'].includes(step.status)) failed++
      if (index < offset || previous[index] === step) continue
      const before = list.children[index-offset]?.querySelector('details')
      const row = stepNode(step, running, chat, before?.open ?? opened.get(index))
      row.dataset.index=index
      if (previous[index]) list.children[index-offset].replaceWith(row)
      else list.append(row)
      previous[index] = step
      changed = true
    }
    if (!changed) return
    title.textContent = [
      commands && commands + ' 条命令', patches && patches + ' 次文件变更',
      previews && previews + ' 次浏览器验证',
      failed && failed + ' 步未完成'
    ].filter(Boolean).join(' · ')
    if (following && panel.open) list.scrollTop = list.scrollHeight
  }
  return update
}
