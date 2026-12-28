import { effortText, limits, modelName, relayUrl, permissionModes } from '../public/rules.js'
export { modelName }
export { profileName } from '../public/rules.js'

export class WebError extends Error {
  constructor(message, status = 400, code) {
    super(message)
    this.status = status
    this.code = code
  }
}

export function check(condition, message = '请求参数不正确。', status, code) {
  if (!condition) throw new WebError(message, status, code)
}

export function publicError(error) {
  return error instanceof WebError ? error.message : '本地服务遇到问题，请重试。'
}

export function fields(value, names) {
  check(value && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).every(key => names.includes(key)), '请求包含不支持的字段。')
}

export const efforts = Object.keys(effortText)
export const verbosity = ['low', 'medium', 'high']

export function endpoint(value) {
  const hint = '请输入纯 HTTPS 中转地址，不含凭据、查询参数或片段。仅本机支持 HTTP。'
  const url = relayUrl(value)
  check(url, hint)
  return url.href.replace(/\/$/, '')
}

// Show only the host of Codex's display-safe provider summary, never arbitrary paths.
export function origin(value) {
  try { return new URL(endpoint(value)).origin } catch { return '' }
}

export function settingsChanges(input, providers, canChangeDefault) {
  fields(input, ['model', 'effort', 'verbosity', 'provider'])
  const edits = []
  function add(keyPath, value) {
    edits.push({ keyPath, value, mergeStrategy: 'replace' })
  }
  if ('model' in input) {
    check(modelName(input.model), '请填写有效的模型名称。')
    add('model', input.model)
  }
  if ('effort' in input) {
    check(efforts.includes(input.effort), '请选择支持的推理强度。')
    add('model_reasoning_effort', input.effort)
  }
  if ('verbosity' in input) {
    check(verbosity.includes(input.verbosity), '请选择回答详略。')
    add('model_verbosity', input.verbosity)
  }
  if ('provider' in input) {
    check(canChangeDefault && providers.some(item => item.id === input.provider), '该服务商不可选。')
    add('model_provider', input.provider)
  }
  check(edits.length, '请先修改至少一项设置。')
  return edits
}

export function chatId(id) {
  check(typeof id === 'string' && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(id), '对话标识无效。')
}

export function validateChat(input, max = limits.prompt) {
  fields(input, ['id', 'profile', 'prompt', 'effort', 'model', 'route', 'revision', 'projectId',
    'additionalProjectIds', 'mode', 'enhancedRoute','handoff','runId','goalLimit'])
  if (input.goalLimit !== undefined) {
    check(Number.isSafeInteger(input.goalLimit) && input.goalLimit>=1 && input.goalLimit<=100,'目标续做上限应为 1 到 100 次。')
    check(input.mode ? input.mode!=='chat' : !!input.projectId,'目标模式需要启用工具。')
  }
  if (input.runId !== undefined) chatId(input.runId)
  check(input.handoff === undefined || typeof input.handoff === 'boolean')
  if (input.mode !== undefined) {
    check(typeof input.mode === 'string' && Object.hasOwn(permissionModes,input.mode), '不支持此权限模式。')
    check(input.mode !== 'workspace' || input.projectId, '工作区模式需要先选择项目目录。')
  }
  if (input.mode === 'enhanced') {
    check(typeof input.enhancedRoute === 'string' && /^[a-f0-9]{64}$/.test(input.enhancedRoute),
      '请先核对增强访问使用的服务商。')
  } else check(input.enhancedRoute === undefined)
  if (input.projectId !== undefined) {
    check(typeof input.projectId === 'string' && /^[a-f0-9]{64}$/.test(input.projectId), '项目标识无效。')
  }
  const ids = input.additionalProjectIds
  if (ids !== undefined) {
    check(input.projectId && Array.isArray(ids) && ids.length <= 15
      && ids.every(id => typeof id === 'string' && /^[a-f0-9]{64}$/.test(id))
      && new Set([input.projectId, ...ids]).size === ids.length + 1, '附加目录无效或重复，最多选择 16 个工作目录。')
  }
  chatId(input.id)
  check(typeof input.prompt === 'string' && input.prompt.trim() && input.prompt.length <= max,
    '请输入问题，单条上限为 ' + max.toLocaleString('en-US') + ' 个字符。')
  check(input.model === '' || modelName(input.model), '模型名称不正确。')
  check(input.effort === '' || efforts.includes(input.effort), '推理强度不正确。')
  check(Number.isSafeInteger(input.revision) && input.revision >= 0)
  check(typeof input.route === 'string' && input.route.length <= 266)
}

export function turnFailure(info) {
  const status = info && typeof info === 'object' ? Object.values(info)[0]?.httpStatusCode : null
  if (info === 'unauthorized' || [401,403].includes(status)) return '中转站拒绝了认证，请在本机检查该配置的登录状态或权限。'
  if (status === 429 || info === 'rateLimitExceeded') return '请求过于频繁，请稍后重试或切换配置。'
  if (info === 'modelNotFound' || status === 404) return '模型或服务地址不可用，请检查配置。'
  if (info === 'contextWindowExceeded') return '对话超出模型上下文限制，请新建对话。'
  if (info === 'badRequest' || status === 400) return '服务不接受当前参数，请检查模型和推理强度。'
  if (typeof info === 'string' && /LimitExceeded|BudgetExceeded/.test(info)) return '当前配置的用量已达上限。'
  if (status >= 500 || info === 'serverOverloaded') return '中转服务暂不可用，请稍后重试。'
  return 'Codex 未完成回答，请检查中转站连接、配置和可用额度。'
}
