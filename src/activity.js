import { projectPath } from './projects.js'
import { changePath } from './changes.js'
import { failureReason, previewFiles } from './details.js'

// Tool arguments, output, diffs and RPC ids may all carry private content.
// Project activity uses a small, fixed vocabulary and display-safe names.
const commands = /^(?:git (?:status|diff|log|show|add|commit|restore|branch|checkout|switch)|(?:npm|pnpm|yarn|bun) (?:run (?:build|test|lint|dev)|test|build|install|lint)|node --test|cargo (?:build|test|check)|go (?:test|build)|pwd|ls|find|rg|grep|cat|head|tail|sed|wc|mkdir|cp|mv|rm|touch|git|npm|pnpm|yarn|bun|node|python3?|pytest|make|cargo|go|swift|xcodebuild|tsc|eslint)(?=\s|$)/
const actions = { read: '读取文件', listFiles: '浏览目录', search: '搜索项目' }

// Keep raw URLs and diagnostics in the on-demand detail, not the step list.
function browserFailure(item) {
  const text=item.contentItems?.find(part=>part.type==='inputText')?.text
  if (!text) return '未收到结果'
  if (text.startsWith('{')) {
    try {
      if (JSON.parse(text).failure?.includes('页面加载不完整')) return '资源超限'
    } catch {}
    return '页面操作失败'
  }
  if (text.includes('MiB') || text.includes('页面请求超过')) return '资源超限'
  if (text.includes('排队超时')) return '排队超时'
  if (text.includes('已停止')) return '已停止'
  if (text.includes('DNS')) return 'DNS 解析失败'
  if (text.includes('超时')) return '请求超时'
  if (text.includes('TLS')) return '证书或握手失败'
  if (text.includes('代理认证')) return '代理认证失败'
  const http=text.match(/HTTP [45]\d\d\b/)
  if (http) return http[0]
  if (text.includes('ECONNRESET')) return '连接被重置'
  if (text.includes('ECONNREFUSED')) return '连接被拒绝'
}

function commandName(item) {
  const action = item.commandActions?.[0]
  if (Object.hasOwn(actions, action?.type)) return actions[action.type]
  return String(action?.command || '').trimStart().match(commands)?.[0] || '终端命令'
}

function counts(diff, kind) {
  if (typeof diff !== 'string' || diff.length > 500000) return {}
  if (kind !== 'update') {
    const lines = (diff.match(/\n/g)?.length ?? 0) + (diff && !diff.endsWith('\n') ? 1 : 0)
    return kind === 'add' ? { added: lines, removed: 0 } : { added: 0, removed: lines }
  }
  let added = 0, removed = 0, hunk = false
  for (const line of diff.split('\n')) {
    if (line.startsWith('@@')) hunk = true
    if (line.startsWith('+') && (hunk || !line.startsWith('+++ '))) added++
    if (line.startsWith('-') && (hunk || !line.startsWith('--- '))) removed++
  }
  return { added, removed }
}

function fileSummary(change, name, preview) {
  const kind = change?.kind?.type
  const path = name(change?.path)
  const move = change?.kind?.move_path ?? change?.kind?.movePath
  const to = move == null ? '' : name(move)
  if (!['add', 'update', 'delete'].includes(kind) || !path || path === '.' || to === null || to === '.') return { kind: 'hidden' }
  return { kind, path, to, ...(preview && counts(change.diff, kind)) }
}

export function projectActivity(scope, emit, capture) {
  const root = scope?.paths ?? scope
  const name = scope?.paths ? value=>changePath(scope,value) : value=>projectPath(root,value)
  const commandsById = new Map()
  const ids = new Map()
  return (method, event) => {
    const item = event.item
    if (!['item/started', 'item/completed'].includes(method) || typeof item?.id !== 'string') return
    const command = item.type === 'commandExecution'
    const browser = item.type==='dynamicToolCall' && !item.namespace && item.tool==='browser_check'
    if (!command && !browser && item.type !== 'fileChange') return
    if (!ids.has(item.id)) {
      ids.set(item.id, ids.size)
    }
    const index = ids.get(item.id)
    const status = method === 'item/started' ? 'inProgress'
      : ['completed', 'failed', 'declined'].includes(item.status) ? item.status : 'unknown'
    const step = { kind: browser ? 'browser' : command ? 'command' : 'patch', status }
    let files
    if (browser) {
      step.label='浏览器验证'
      if (item.success===false) step.status='failed'
      if (step.status==='failed') step.reason=browserFailure(item)
    } else if (command) {
      if (item.command) commandsById.set(item.id,item.command)
      const reason = failureReason(item)
      if (reason) step.reason = reason
      step.label = commandName(item)
      if (Number.isSafeInteger(item.exitCode)) step.exitCode = item.exitCode
    } else {
      const changes = Array.isArray(item.changes) ? item.changes : []
      files = (capture ? changes : changes.slice(0,previewFiles)).map((change,i)=>fileSummary(change,name,i<previewFiles))
      step.files = files.slice(0,previewFiles)
      step.total = changes.length
    }
    const duration = item.durationMs ?? (item.completedAtMs - item.startedAtMs)
    if (status !== 'inProgress' && Number.isSafeInteger(duration) && duration >= 0) step.duration = duration
    if (capture) {
      const info = command && !item.command ? {...item,command:commandsById.get(item.id)} : item
      const detailId = capture(info,root,files)
      if (detailId) step.detailId = detailId
      if (detailId && files?.length>previewFiles) step.hasFileList=true
    }
    if (method==='item/completed') commandsById.delete(item.id)
    emit({ type: 'step', index, step })
  }
}
