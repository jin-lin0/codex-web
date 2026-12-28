import { $, el, icon, messageNode } from './render.js'
import { ticket } from './chat.js'
import { api } from './api.js'
import { workLog } from './activity.js'

function savedMessage(item, chat, retry, expanded, previousRows) {
  const node = messageNode(item, chat.profile, retry)
  if (item.steps?.length) {
    workLog(node, item, chat, false, expanded, previousRows)()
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
  heading.append(icon('shield'), outside ? '允许此命令在沙箱外执行一次？' : turn ? '允许本轮访问以下路径？' : request.kind === 'command' ? '允许执行这条命令？' : '允许这些文件更改？')
  card.append(heading)
  if (request.reason) card.append(el('p', '', request.reason))
  if (request.cwd) card.append(el('p', 'approval-path', request.cwd))
  card.append(el('pre', '', request.detail))
  card.append(el('p', outside ? 'error' : 'muted', outside
    ? '此命令及其子进程可能访问工作区外的文件、凭证和网络。仅在理解完整命令并信任其来源时允许。'
    : turn ? '本轮后续命令也可使用此权限，回答结束后自动收回。'
    : '请核对路径与操作。批准只对这一次操作有效。'))
  const error = el('p', 'error')
  error.hidden = true
  const row = el('div', 'row')
  const accept = outside ? ['acceptOutside','允许沙箱外执行一次'] : ['accept',turn?'允许本轮':'仅允许这一次']
  for (const [decision, label] of [['decline','拒绝'],accept]) {
    const button = el('button', decision==='decline' ? 'outline' : outside ? 'primary destructive' : 'primary', label)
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
  const progress = el('div', 'progress')
  const approvals = el('div', 'approvals')
  progress.setAttribute('role', 'status')
  approvals.setAttribute('aria-live', 'polite')
  body.classList.add('streaming')
  body.append(text)
  node.append(progress, approvals)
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
    const summary = [chat.profile, answer.provider, answer.model, answer.effort].filter(Boolean).join(' · ')
    if (meta.textContent !== summary) meta.title = meta.textContent = summary
    progress.hidden = !job.status || !!job.approvals.size
    if (progress.textContent !== job.status) progress.textContent = job.status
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
  return { node, update }
}

export function setupMessages(retry) {
  const scroll = $('scroll')
  const list = $('messages')
  let follow = true, stream, frame

  function toBottom() {
    follow = true
    scroll.scrollTop = scroll.scrollHeight
    $('latest').hidden = true
  }
  $('latest').onclick = toBottom
  scroll.onscroll = () => {
    follow = scroll.scrollHeight - scroll.clientHeight - scroll.scrollTop < 80
    $('latest').hidden = follow || !scroll.clientHeight
  }
  new ResizeObserver(() => { if (follow) toBottom() }).observe(scroll)

  function render(chat, job, append = false) {
    cancelAnimationFrame(frame)
    frame = null
    stream = null
    waiting(false)
    $('conversation').classList.toggle('empty', !chat.messages.length)
    if (!append) list.replaceChildren()
    else list.querySelectorAll('.retry').forEach(node=>node.remove())
    for (const message of chat.messages.slice(list.childElementCount)) {
      if (job?.answer === message) {
        stream = streamingMessage(chat, job)
        list.append(stream.node)
      } else {
        const last = message === chat.messages.at(-1)
        list.append(savedMessage(message, chat, last ? retry : null))
      }
    }
    toBottom()
  }
  return {
    render,
    refresh() {
      if (frame || !stream) return
      frame = requestAnimationFrame(() => {
        frame = null
        stream?.update()
        if (follow) toBottom()
      })
    },
    finish(chat, answer) {
      cancelAnimationFrame(frame)
      frame = null
      const expanded = stream?.node.querySelector('.work-log')?.open
      const previousRows=new Map()
      for (const row of stream?.node.querySelectorAll('.work-log li') || []) {
        previousRows.set(Number(row.dataset.index),row.querySelector('details')?.open)
      }
      stream?.node.replaceWith(savedMessage(answer, chat, retry, expanded, previousRows))
      stream = null
      waiting(false)
      if (follow) toBottom()
    }
  }
}
