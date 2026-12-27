import { el, icon } from './render.js'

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

function stepNode(step, running) {
  const row = el('li')
  if (step.kind === 'limit') {
    row.append('仅展示前 80 步')
    return row
  }
  const command = step.kind === 'command'
  const status = !running && step.status === 'inProgress' ? 'unknown' : step.status
  const head = el('div', 'step-head')
  head.append(icon(command ? 'terminal' : 'edit'),
    el('b', '', command ? step.label : '文件变更' + (step.total ? ' · ' + step.total : '')))
  if (step.duration != null) {
    head.append(el('span', 'duration', step.duration < 1000 ? step.duration + ' ms' : (step.duration / 1000).toFixed(1) + ' s'))
  }
  if (command && step.exitCode != null && step.exitCode !== 0) {
    head.append(el('span', 'exit', '退出码 ' + step.exitCode))
  }
  head.append(el('span', 'state ' + status, state[status] || state.unknown))
  row.append(head)
  if (!command) {
    for (const file of step.files) row.append(fileRow(file))
    if (step.total > step.files.length) row.append(el('div', 'file-row', '另有 ' + (step.total - step.files.length) + ' 个文件'))
  }
  return row
}

// Keep disclosure state, text selection and focus while streaming updates arrive.
export function workLog(node, answer, running = false, expanded) {
  const panel = el('details', 'work-log')
  const heading = el('summary')
  const title = el('span')
  const list = el('ol')
  heading.append(icon('list'), title, icon('chevron'))
  panel.append(heading, list)
  const previous = []
  return () => {
    const steps = answer.steps
    if (!steps?.length) return
    if (!panel.parentNode) {
      panel.open = expanded ?? (running || steps.length <= 3)
      node.querySelector('.body').before(panel)
    }
    const following = list.scrollHeight - list.scrollTop - list.clientHeight < 48
    let commands = 0, patches = 0, failed = 0, changed = false
    for (const [index, step] of steps.entries()) {
      if (step.kind === 'command') commands++
      if (step.kind === 'patch') patches++
      if (['failed', 'declined', 'unknown'].includes(step.status)) failed++
      if (previous[index] === step) continue
      const row = stepNode(step, running)
      if (previous[index]) list.children[index].replaceWith(row)
      else list.append(row)
      previous[index] = step
      changed = true
    }
    if (!changed) return
    title.textContent = [
      commands && commands + ' 条命令', patches && patches + ' 次文件变更',
      failed && failed + ' 步未完成', steps.at(-1).kind === 'limit' && '更多步骤已省略'
    ].filter(Boolean).join(' · ')
    if (following && panel.open) list.scrollTop = list.scrollHeight
  }
}
