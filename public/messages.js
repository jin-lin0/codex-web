import { $, el, icon, button, messageNode, messageMeta } from './render.js'
import { lastTurnStart, ticket } from './chat.js'
import { api } from './api.js'
import { workLog } from './activity.js'

function savedMessage(item, chat, retry, log) {
  const node = messageNode(item, chat.profile, retry)
  if (item.steps?.length) {
    if (log) node.querySelector('.body').before(log)
    else workLog(node,item,chat)()
    if (item.error || item.stopped) {
      node.querySelector('.actions').before(el('p', 'muted', '已执行的操作不会自动撤销。重试会重新提交整个任务，请先检查文件改动。'))
    }
  }
  return node
}

function waiting(value) {
  const latest = $('latest')
  if (latest.classList.contains('waiting') === value) return
  latest.classList.toggle('waiting', value)
  latest.setAttribute('aria-label', value ? '查看待审批请求' : '滚动到底部')
  latest.replaceChildren(icon('down'))
  if (value) latest.prepend('查看审批')
}

function questionCard(job,request) {
  const card = el('section','approval questions')
  card.append(el('h3','','Codex 需要你补充信息'))
  const inputs = request.questions.map(q=>{
    const label = el('label','',q.question)
    const input = el('textarea')
    input.rows = 2
    input.maxLength = 4000
    input.placeholder = '输入回答，请勿填写凭证'
    for (const choice of q.options || []) {
      const option = el('button','outline',choice.label)
      option.title = choice.description || ''
      option.onclick = ()=>{ input.value=choice.label; input.focus() }
      label.append(option)
    }
    label.append(input)
    card.append(label)
    return input
  })
  const row = el('div','row')
  const error = el('p','error')
  card.append(error,row)
  for (const skip of [true,false]) {
    const submit = el('button',skip?'outline':'primary',skip?'跳过':'提交回答')
    submit.onclick = async () => {
      row.inert = true
      try {
        await api('control',{...ticket(job),action:'answer',requestId:request.requestId,
          answers:skip?[]:inputs.map(i=>i.value.trim())})
      } catch (e) { error.textContent=e.message; row.inert=false }
    }
    row.append(submit)
  }
  return card
}

function approvalCard(chat, request) {
  const card = el('section', 'approval')
  const heading = el('h3')
  const turn = request.kind === 'permissions'
  const outside = request.kind === 'outside'
  const sensitive = request.kind === 'sensitive'
  const edit = request.operation==='replace'
  if (sensitive) {
    card.classList.add('sensitive')
    heading.append(icon('alert'),edit?'高风险 · 修改敏感文件':'高风险 · 读取敏感文件')
  } else heading.append(icon('shield'), outside ? '允许此命令在沙箱外执行一次？' : turn ? '允许本轮访问以下路径？' : request.kind === 'command' ? '允许执行这条命令？' : '允许这些文件更改？')
  card.append(heading)
  if (request.reason) card.append(el('p', '', request.reason))
  if (request.cwd) card.append(el('p', 'approval-path', request.cwd))
  card.append(el('pre', '', request.detail))
  if (sensitive) {
    if (edit) {
      card.append(el('pre','', '- '+request.change.before+'\n+ '+request.change.after))
      card.append(el('p','risk','只替换上面这一处文本，可能影响凭证或服务连接。'))
    } else {
      card.append(el('p','risk','文件全文可能包含密钥，将发送给 '+chat.profile+' · '+request.provider+'，并保留在 CLI 会话中。'))
    }
  }
  if (outside) card.append(el('p','error','此命令及子进程可能访问工作区外的文件、凭证和网络。'))
  const error = el('p', 'error')
  error.hidden = true
  const row = el('div', 'row')
  const accept = sensitive ? ['acceptSensitive',edit?'仅修改这一次':'仅发送这一次'] :
    outside ? ['acceptOutside','允许沙箱外执行一次'] : ['accept',turn?'允许本轮':'仅允许这一次']
  for (const [decision, label] of [['decline','拒绝'],accept]) {
    const button = el('button', decision==='decline' ? 'outline' : outside || sensitive ? 'primary destructive' : 'primary', label)
    button.disabled = !!request.sending
    button.onclick = async () => {
      if (request.sending) return
      error.hidden = true
      request.sending = true
      for (const child of row.children) child.disabled = true
      try {
        await api('approval', { id: chat.id, requestId: request.requestId, decision })
      } catch (e) {
        request.sending = false
        error.textContent = e.message
        error.hidden = false
        for (const child of row.children) child.disabled = false
      }
    }
    row.append(button)
  }
  card.append(error, row)
  return card
}

function streamingMessage(chat, job) {
  const node = messageNode({ role: 'assistant', text: '' }, chat.profile)
  const body = node.querySelector('.body')
  const meta = node.querySelector('small')
  const text = document.createTextNode('')
  const progress = $('taskStatus')
  const approvals = el('div', 'approvals')
  approvals.setAttribute('aria-live', 'polite')
  body.classList.add('streaming')
  body.append(text)
  node.append(approvals)
  const steps = workLog(node, job.answer, chat, true)
  let replacements = 0, stepVersion = 0
  const cards = new Map()
  function update() {
    const answer = job.answer
    if (job.stepVersion !== stepVersion) {
      stepVersion = job.stepVersion
      steps()
    }
    waiting(job.approvals.size > 0)
    if (replacements !== job.replacements) {
      replacements = job.replacements
      text.data = answer.text
    } else if (text.length < answer.text.length) text.appendData(answer.text.slice(text.length))
    body.hidden = !text.length
    messageMeta(meta, chat.profile, answer)
    const pending = job.approvals.values().next().value
    const status = pending ? pending.kind==='question'?'等待回答':'等待审批' : job.status || '正在回复…'
    if (progress.textContent!==status) {
      progress.textContent=progress.title=status
      progress.classList.toggle('needs-action',!!pending)
    }
    for (const [id, card] of cards) {
      if (job.approvals.has(id)) continue
      card.remove()
      cards.delete(id)
    }
    for (const [id, request] of job.approvals) {
      if (cards.has(id)) continue
      const card = request.kind==='question' ? questionCard(job,request) : approvalCard(chat, request)
      approvals.append(card)
      cards.set(id, card)
    }
  }
  update()
  return { node, update, steps }
}

export function setupMessages(retry, saveAsTemplate, fork, loadOlder) {
  const scroll = $('scroll')
  const list = $('messages')
  let follow = true, stream, frame, ticker, lastTop=0
  function timeTask(job) {
    clearInterval(ticker)
    if (!job) return
    const tick=()=>{
      const elapsed=Math.max(0, Math.floor((Date.now()-job.since)/1000))
      const minutes=Math.floor(elapsed/60)
      $('taskTimer').textContent=minutes+':'+String(elapsed%60).padStart(2,'0')
    }
    tick()
    ticker=setInterval(tick,1000)
  }

  function toBottom() {
    follow = true
    scroll.scrollTop = scroll.scrollHeight
    lastTop=scroll.scrollTop
    $('latest').hidden = true
  }
  $('latest').onclick = toBottom
  const earlier=$('earlier')
  earlier.onclick=()=>loadOlder(false,true)
  function trackPosition() {
    lastTop=scroll.scrollTop
    follow=scroll.scrollHeight-scroll.clientHeight-lastTop<=3
    $('latest').hidden=follow || !scroll.clientHeight
  }
  scroll.onscroll=()=>{
    const upward=scroll.scrollTop<lastTop
    trackPosition()
    if (upward && lastTop<=48 && !earlier.hidden && !earlier.disabled) loadOlder()
  }
  // A short page may not have enough content to fire a scroll event.
  scroll.addEventListener('wheel',event=>{
    if (event.deltaY>=0 || event.ctrlKey || scroll.scrollTop>0 || earlier.hidden || earlier.disabled) return
    for (let el=event.target;el && el!==scroll;el=el.parentElement) {
      if (el.scrollTop>0) return
    }
    loadOlder()
  },{passive:true})
  new ResizeObserver(() => {
    const focus=document.activeElement
    if (list.contains(focus) && focus.matches('.preview-zoom')) {
      focus.scrollIntoView({block:'nearest'})
    } else if (follow) toBottom()
  }).observe(scroll)

  function historyNode(message,chat,last=false) {
    const node=savedMessage(message,chat,last?retry:null)
    if (message.role==='user' && message.text && !message.goalStep) {
      node.querySelector('.actions').append(button('list','存为模板',()=>saveAsTemplate(message.text)),
        button('compare','在新对话编辑并分支',()=>fork(message)))
    }
    return node
  }

  // Keep the live answer, expanded tools and any pending approvals in place.
  // Measure the same message on both sides of the insertion, including any
  // size change when the last page removes the load button.
  function prepend(chat,items,updateHeader) {
    const anchor=list.firstElementChild
    const top=anchor?.getBoundingClientRect().top
    const fragment=document.createDocumentFragment()
    for (const item of items) fragment.append(historyNode(item,chat))
    list.prepend(fragment)
    updateHeader()
    if (anchor) scroll.scrollTop+=anchor.getBoundingClientRect().top-top
    trackPosition()
  }

  function render(chat, job, append = false, preserve = false) {
    const keepTop=preserve && !follow ? scroll.scrollTop : null
    cancelAnimationFrame(frame)
    frame = null
    stream = null
    timeTask(job)
    waiting(false)
    if (!append) list.replaceChildren()
    else list.querySelectorAll('.retry').forEach(node=>node.remove())
    for (const message of chat.messages.slice(list.childElementCount)) {
      if (job?.answer === message) {
        stream = streamingMessage(chat, job)
        list.append(stream.node)
      } else list.append(historyNode(message,chat,message===chat.messages.at(-1)))
    }
    if (keepTop===null) toBottom()
    else {
      scroll.scrollTop=keepTop
      trackPosition()
    }
  }
  return {
    render,prepend,
    // Keep expanded tools and any in-progress answers to questions mounted
    // even if the CLI corrects an earlier part of this turn.
    updateInputs(chat,replace) {
      if (!stream) return
      if (replace) {
        const start=lastTurnStart(chat.messages)+1
        while (list.childElementCount>start+1) stream.node.previousElementSibling.remove()
      }
      for (const item of chat.messages.slice(list.childElementCount-1,-1)) {
        stream.node.before(historyNode(item,chat))
      }
      stream.update()
      if (follow) toBottom()
    },
    refresh() {
      if (frame || !stream) return
      frame = requestAnimationFrame(() => {
        frame = null
        stream?.update()
        if (follow) toBottom()
      })
    },
    finish(chat, answer) {
      timeTask(null)
      cancelAnimationFrame(frame)
      frame = null
      if (stream) {
        const log=stream.steps(false)
        const list=log?.querySelector('ol')
        const scrollTop=list?.scrollTop
        const focused=log?.contains(document.activeElement) && document.activeElement
        stream.node.replaceWith(savedMessage(answer,chat,retry,log))
        if (list) list.scrollTop=scrollTop
        if (focused) focused.focus({preventScroll:true})
      }
      stream = null
      waiting(false)
      if (follow) toBottom()
    }
  }
}
