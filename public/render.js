import { defaultOpen } from './storage.js'
import { effortText, sessionLimitLabel } from './rules.js'

export const $ = id => document.getElementById(id)

const paths = {
  more:'M5 12h.4M12 12h.4M19 12h.4',pin:'M9 4h6l-1 6 4 5H6l4-5-1-6ZM12 15v6',
  team:'M15 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2M12 7.5a3.5 3.5 0 1 1-7 0 3.5 3.5 0 0 1 7 0M16 4a3.5 3.5 0 0 1 0 7m6 10v-2a4 4 0 0 0-4-4',
  image:'M5 3.5h14a2 2 0 0 1 2 2v13a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-13a2 2 0 0 1 2-2ZM3 17l5-5 4 4 4-5 5 5M15 8a1.5 1.5 0 1 1-3 0 1.5 1.5 0 0 1 3 0Z',
  browser:'M4 4h16a1.5 1.5 0 0 1 1.5 1.5v13A1.5 1.5 0 0 1 20 20H4a1.5 1.5 0 0 1-1.5-1.5v-13A1.5 1.5 0 0 1 4 4ZM3 9h18M6 6.5h.1M9 6.5h.1',
  target:'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0ZM17 12a5 5 0 1 1-10 0 5 5 0 1 1 10 0ZM12 11v2m-1-1h2',
  archive:'M3 4h18v4H3zM5 8v12h14V8M10 12h4',
  restore:'M4 10h10a6 6 0 0 1 0 12h-3M10 4l-6 6 6 6',
  key:'M14 13a6 6 0 1 0-3-3l-8 8v3h4v-3h3v-3h2ZM17 7h.01',
  fileCode:'M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8ZM14 2v6h6M10 12l-3 3 3 3m4-6 3 3-3 3',
  external:'M14 4h6v6M20 4 9 15M10 5H5a1 1 0 0 0-1 1v13a1 1 0 0 0 1 1h13a1 1 0 0 0 1-1v-5',
  folder:'M3 6a2 2 0 0 1 2-2h4l2.5 2.8H19a2 2 0 0 1 2 2V18a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2ZM3 10h18',
  compose:'m15 5 4 4M5 19l4.5-1L21 6.5 17.5 3 6 14.5 5 19ZM12 4H5a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2h13a2 2 0 0 0 2-2v-7',
  terminal:'M4 6l6 6-6 6m8 0h8',
  clock:'M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0ZM12 7v5l3 2',
  alert:'M12 8v5m0 3h.01M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0Z',
  arrow:'M5 12h14m-6-6 6 6-6 6',
  panel:'M5 3.5h14A2.5 2.5 0 0 1 21.5 6v12a2.5 2.5 0 0 1-2.5 2.5H5A2.5 2.5 0 0 1 2.5 18V6A2.5 2.5 0 0 1 5 3.5ZM9 4v16',
  plus:'M12 4v16M4 12h16', x:'M6 6l12 12M6 18 18 6',
  search:'M18 10.5a7.5 7.5 0 1 1-15 0 7.5 7.5 0 0 1 15 0Zm-2.2 5.3L21 21',
  shield:'M12 2.5c2.6 2 5.6 3 8 3.3v5c0 5.1-3.3 8.7-8 10.7-4.7-2-8-5.6-8-10.7v-5C6.4 5.5 9.4 4.5 12 2.5ZM8.7 12l2.2 2.3 4.7-5',
  lock:'M5 10h14v11H5zM8 10V7a4 4 0 1 1 8 0v3m-4 4v3',
  sliders:'M3 7h3m5 0h10M3 17h10m5 0h3M11 7a2.5 2.5 0 1 1-5 0 2.5 2.5 0 0 1 5 0Zm7 10a2.5 2.5 0 1 1-5 0 2.5 2.5 0 0 1 5 0Z',
  cube:'m12 2 9 5v10l-9 5-9-5V7l9-5ZM3 7l9 5 9-5m-9 5v10M7.5 4.5l9 5',
  up:'M12 20V4m-7 7 7-7 7 7', down:'M12 4v16m-7-7 7 7 7-7', chevron:'m6 9 6 6 6-6',
  stop:'M6 6h12v12H6z', check:'m4 12 5.5 5.5L20 7',
  code:'m7 7-5 5 5 5m10-10 5 5-5 5M14 4l-4 16',
  bug:'M6.5 10h11v5a5.5 5.5 0 0 1-11 0ZM9 10V8a3 3 0 0 1 6 0v2M9 5 7 3m8 2 2-2M3 8l3.5 3.5M3 14h3.5M3 20l4-3m14-9-3.5 3.5M21 14h-3.5M21 20l-4-3M12 15v5',
  compare:'M3 7h18m-5-5 5 5-5 5m5 5H3l5-5m-5 5 5 5',
  list:'M9 6h12M9 12h12M9 18h12M3 5l1 1.5L6 4m-3 7 1 1.5L6 10m-3 7 1 1.5L6 16',
  chat:'M20.5 14.5a4 4 0 0 1-4 4h-7l-5 3v-4a4 4 0 0 1-1.5-3V7a4 4 0 0 1 4-4h9.5a4 4 0 0 1 4 4Z',
  edit:'M15 5l4 4M4 20l4.5-1L21 6.5 17.5 3 5 15.5 4 20Z',
  trash:'M3 6h18M9 6V3h6v3m-9 0 1 15h10l1-15M10 10v7m4-7v7',
  copy:'M9 9h12v12H9zM15 6V3H3v12h3',
  refresh:'M20 10a8 8 0 0 0-14-3L3 10m0-6v6h6m-5 4a8 8 0 0 0 14 3l3-3m0 6v-6h-6',
  moon:'M20.7 14A9 9 0 0 1 10 3.3 9 9 0 1 0 20.7 14Z',
  sun:'M16 12a4 4 0 1 1-8 0 4 4 0 0 1 8 0Zm-4-10v2m0 16v2M2 12h2m16 0h2M5 5l1.5 1.5m11 11L19 19M5 19l1.5-1.5m11-11L19 5'
}

export function el(tag, className, text) {
  const node = document.createElement(tag)
  if (className) node.className = className
  if (text != null) node.textContent = text
  return node
}

export function icon(name) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg','svg')
  const path = document.createElementNS(svg.namespaceURI, 'path')
  for (const [key, value] of Object.entries({viewBox:'0 0 24 24', fill:name === 'stop' ? 'currentColor':'none',
    stroke:'currentColor', 'stroke-width':'1.75','stroke-linecap':'round','stroke-linejoin':'round',
    'aria-hidden':'true',class:'icon'})) svg.setAttribute(key,value)
  path.setAttribute('d', paths[name])
  svg.append(path)
  return svg
}

export function avatar(name, profiles) {
  const index = name === 'default' ? 0 : 1 + Math.max(0, profiles.filter(p => p !== 'default').indexOf(name)) % 5
  return el('b', 'avatar c' + index, name.slice(0, 1).toUpperCase())
}

export function profileOption(name, profiles, selected, choose) {
  const b = el('button', 'option')
  b.type = 'button'
  b.title = name
  b.append(avatar(name, profiles), el('span', 'name', name))
  b.setAttribute('aria-pressed', String(selected))
  if (selected) {
    b.classList.add('selected')
    b.append(icon('check'))
  }
  b.onclick = () => choose(name)
  return b
}

export function button(name, title, fn, label = '') {
  const b = el('button')
  b.type = 'button'
  b.title = title
  b.setAttribute('aria-label', title)
  b.append(icon(name))
  if (label) b.append(label)
  b.onclick = fn
  return b
}

export function copyButton(text, showLabel = false) {
  const label = typeof showLabel==='string' ? showLabel : showLabel ? '复制代码' : ''
  const b = button('copy', label || '复制', async () => {
    try {
      await navigator.clipboard.writeText(text)
      b.replaceChildren(icon('check'), showLabel ? '已复制' : '')
    } catch { b.textContent = '请手动复制' }
    setTimeout(() => b.replaceChildren(icon('copy'), label), 1600)
  }, label)
  return b
}

// Render a small Markdown subset only via DOM text nodes. No HTML or external image loads.
function inline(node, text, bold=true) {
  const tokens = /\x60([^\x60\n]+)\x60|\*\*([^*\n]+)\*\*|\[([^\]\n]{1,280})\]\((<[^<>\n]{1,4096}>|(?:[^()\n\\]|\\[()]|\([^()\n]*\)){1,4096})\)/gi
  let last = 0
  for (const match of text.matchAll(tokens)) {
    node.append(text.slice(last, match.index))
    if (match[1]) node.append(el('code','',match[1]))
    else if (match[2]) {
      const strong=el('strong')
      if (bold) inline(strong,match[2],false)
      else strong.textContent=match[2]
      node.append(strong)
    } else {
      const label=match[3].replace(/^\x60(.+)\x60$/,'$1')
      const target=match[4].trim().replace(/^<(.+)>$/,'$1').replace(/\\([()])/g,'$1')
      if (/^https?:\/\/[^\s]+$/i.test(target)) {
        const a=el('a','',label)
        a.href=target
        a.target='_blank'
        a.rel='noreferrer noopener'
        node.append(a)
      } else if (/^file:\/\/\//i.test(target) || (target && !/^[a-z][\w+.-]*:|^\/\/|^[#?]|[\\\x00-\x1f]/i.test(target.replace(/:\d+(?::\d+)?$/,'')))) {
        const link=el('button','finder-link',label)
        link.type='button'
        link.dataset.path=target
        link.title='在 Mac 访达中显示 · '+target
        node.append(link)
      } else node.append(match[0])
    }
    last = match.index + match[0].length
  }
  node.append(text.slice(last))
}

function cells(line) { return line.trim().replace(/^\||\|$/g,'').split('|').map(s=>s.trim()) }

export function markdown(text) {
  const out = document.createDocumentFragment()
  if (text.length > 300000) {
    out.append(el('div','plain',text))
    return out
  }
  const lines = text.split(/\r?\n/)
  let block = null
  for (let i=0; i<lines.length; i++) {
    const line = lines[i]
    if (!line.trim()) { block = null; continue }
    const fence = line.match(/^\s*(\x60{3,}|~{3,})(.*)/)
    const heading = line.match(/^ *(#{1,6})\s+(.+)/)
    const bullet = line.match(/^\s*([-+*]|\d{1,8}[.)])\s+(.+)/)
    if (fence) {
      const code = []
      while (++i < lines.length && !lines[i].trimStart().startsWith(fence[1])) code.push(lines[i])
      const wrapper = el('div', 'code-block')
      const source = code.join('\n')
      const header = el('header','',fence[2].trim().slice(0,30) || '代码')
      header.append(copyButton(source, true))
      const pre = el('pre')
      pre.append(el('code', '', source))
      wrapper.append(header, pre)
      out.append(wrapper)
      block = null
    } else if (line.includes('|') && lines[i+1]?.includes('|') && cells(lines[i+1]).every(s=>/^:?-{3,}:?$/.test(s))) {
      const wrap = el('div', 'table-wrap')
      const table = el('table')
      const row = (value, tag) => {
        const tr = el('tr')
        for (const cell of cells(value)) {
          const td = el(tag)
          inline(td, cell)
          tr.append(td)
        }
        table.append(tr)
      }
      row(line,'th')
      i++
      while (lines[i+1]?.includes('|')) row(lines[++i],'td')
      wrap.append(table)
      out.append(wrap)
      block = null
    } else if (heading) {
      const h = el('h' + Math.min(heading[1].length + 1, 4))
      inline(h, heading[2])
      out.append(h)
      block = null
    } else if (/^ *(?:-{3,}|\*{3,})\s*$/.test(line)) {
      out.append(el('hr'))
      block = null
    } else if (bullet) {
      const tag = /^\d/.test(bullet[1]) ? 'ol' : 'ul'
      if (block?.localName !== tag) {
        block = el(tag)
        if (tag === 'ol') block.start = parseInt(bullet[1],10)
        out.append(block)
      }
      const li = el('li')
      inline(li,bullet[2])
      block.append(li)
    } else {
      const tag = line.startsWith('>') ? 'blockquote' : 'p'
      if (block?.localName !== tag) {
        block = el(tag)
        out.append(block)
      } else block.append(el('br'))
      inline(block, line.replace(/^> ?/,''))
    }
  }
  return out
}

export function enlarge(image, title='浏览器截图') {
  const modal=el('dialog','screenshot-dialog')
  modal.setAttribute('aria-label',title)
  const bar=el('div','dialog-title')
  const close=button('x','关闭',()=>modal.close())
  close.className='icon-btn'
  const download=el('a','outline','下载')
  download.href=image.src
  download.download=image.src.startsWith('data:image/png;') ? 'preview.png' : 'preview.jpg'
  bar.append(el('h2','',title),download,close)
  const picture=image.cloneNode()
  picture.onclick=()=>modal.classList.toggle('original')
  modal.append(bar,picture)
  modal.onclose=()=>{
    modal.remove()
    const trigger=image.closest('button')
    if (trigger?.isConnected) {
      trigger.focus({preventScroll:true})
      trigger.scrollIntoView({block:'nearest'})
    }
  }
  document.body.append(modal)
  modal.showModal()
  close.focus()
}

export function imageThumb(url, index) {
  const label='图片 '+(index+1)
  const image=el('img')
  image.alt=label
  image.src=url
  const zoom=el('button','image-thumb')
  zoom.type='button'
  zoom.title='查看'+label
  zoom.setAttribute('aria-label',zoom.title)
  zoom.append(image)
  zoom.onclick=()=>enlarge(image,label)
  return zoom
}

export function messageMeta(node, profile, item) {
  const summary=[profile,item.model,effortText[item.effort] || item.effort].filter(Boolean).join(' · ')
  if (node.textContent!==summary) node.textContent=summary
  const detail=[profile,item.provider,item.model,item.effort].filter(Boolean).join(' · ')
  if (node.title!==detail) node.title=detail
}

const goalStates = {
  handoff:'已达强制交接次数',
  complete:'目标已完成', blocked:'目标未完成', limit:'已达续做上限',
  unclear:'目标暂停 · 无法确认进度', stalled:'目标暂停 · 无新进展', error:'目标中断'
}

export function messageNode(item, profile, retry) {
  const assistant = item.role === 'assistant'
  const node = el('article','message ' + item.role)
  const body = el('div','body')
  if (assistant) {
    const meta = el('div','msg-meta')
    const image = el('img')
    image.src = '/icon.svg'
    image.alt = ''
    const info=el('small')
    messageMeta(info,profile,item)
    meta.append(image,'Codex',info)
    node.append(meta)
    body.append(markdown(item.text))
  } else body.textContent = item.text
  if (item.handoff) {
    const note = item.handoffNote
    const tag = el('details',note?.fallback?'handoff-label fallback':'handoff-label')
    tag.dataset.view='handoff'
    tag.open=defaultOpen('handoff')
    const heading=el('summary')
    heading.append(icon('list'),el('span','','已交接至新线程 · '+(note?.label || '历史交接')),icon('chevron'))
    tag.append(heading)
    if (note?.text) {
      const toolbar=el('div','detail-toolbar','新线程收到的摘要')
      toolbar.append(copyButton(note.text,'复制摘要'))
      tag.append(toolbar,el('pre','detail-text',note.text))
    } else tag.append(el('p','muted','这次交接没有可读取的摘要原文。'))
    node.append(tag)
  }
  if (item.compacted) node.append(el('p','compact-note','Codex 已执行原生上下文压缩，CLI 未返回摘要正文。'))
  if (item.steer) node.append(el('small','steer-label','补充'))
  if (item.goalStep) {
    const step=el('details','goal-step')
    const title=el('summary')
    const label=({review:'自动核对目标',wait:'定时复查',retry:'自动重试',verify:'自动复核成果',replan:'重新规划',suggestion:'按分析建议续做'})[item.goalStep] || '自动续做'
    title.append(icon('target'),label,icon('chevron'))
    step.append(title,el('div','plain',item.text.split('\n')[0]))
    node.append(step)
    body.textContent=item.text.split('\n').slice(1).join('\n')
    body.hidden=!body.textContent
  }
  if (!assistant && item.images?.length) {
    const gallery=el('div','message-images')
    gallery.append(...item.images.map(imageThumb))
    node.append(gallery)
  }
  node.append(body)
  if (item.analysis) {
    const {state,profile,model,text,usage}=item.analysis
    const card=el('details','goal-step')
    card.open=true
    const title=el('summary')
    const label=({error:'分析失败，已停止',suggestion:'分析建议',complete:'分析确认完成',blocked:'暂无可行方向'})[state]
    const retries=item.analysis.retries
    title.append(icon('target'),[label,profile,model,retries && '重试 '+retries+' 次',usage && usage.toLocaleString()+' tokens'].filter(Boolean).join(' · '),icon('chevron'))
    card.append(title,el('div','plain',text))
    node.append(card)
  }
  if (item.goalRetry) node.append(el('div','goal-result','服务暂时不可用，本轮未完成'))
  if (Object.hasOwn(goalStates,item.goalState)) {
    const status=el('div','goal-result '+item.goalState)
    const reason = item.compactionUnsupported ? '中转站不支持上下文压缩'
      : item.sessionLimit ? '已达' + sessionLimitLabel(item.sessionLimit) : ''
    const label = reason && item.goalState==='handoff' ? reason : [reason,goalStates[item.goalState]].filter(Boolean).join(' · ')
    status.append(icon(item.goalState==='complete'?'check':item.goalState==='handoff'?'compare':'alert'),label)
    node.append(status)
  }
  if (item.error) node.append(el('p','error',item.error))
  const buttons = el('div', 'actions')
  if (item.text && !item.goalStep) buttons.append(copyButton(item.text))
  if (item.stopped) buttons.append(el('small','','已停止'))
  if (retry && item.analysis?.state==='error' && item.goalState==='error') {
    const again=button('refresh','仅重新分析已保存的成果',()=>retry('analysis'),'重新分析')
    again.className='retry'
    buttons.append(again)
  } else if (retry && (item.stopped || item.error)) {
    const label = item.needsNewChat ? '新建对话' : '重试'
    if (!item.needsNewChat && (item.steps?.length || item.stopped)) {
      const resume = button('arrow','继续任务',()=>retry('continue'),'继续')
      resume.className = 'retry'
      buttons.append(resume)
    }
    const again = button(item.needsNewChat ? 'compose' : 'refresh',label,()=>retry('retry'),label)
    again.className = 'retry'
    buttons.append(again)
  }
  if (item.usage) buttons.append(el('small','','本轮 '+item.usage.toLocaleString()+' tokens'))
  node.append(buttons)
  return node
}
