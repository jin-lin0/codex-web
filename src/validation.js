import { effortText, limits, modelName, relayUrl, permissionModes, isElevatedMode, sessionLimitLabel } from '../public/rules.js'
export { modelName }
export { profileName } from '../public/rules.js'

export function isPirtenProfile(profile) {
  return typeof profile==='string' && profile.toLowerCase()==='pirten'
}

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

// Only inline raster data produced by the composer. Never forward arbitrary
// URLs, local paths, provider file IDs or client-supplied RPC objects.
export function validImage(url) {
  if (typeof url !== 'string' || url.length > 4*Math.ceil(limits.imageBytes/3)+23) return false
  const prefix = /^data:image\/(png|jpeg);base64,/.exec(url)
  if (!prefix) return false
  const data = url.slice(prefix[0].length)
  const bytes = Buffer.from(data,'base64')
  if (bytes.length < 32 || bytes.length > limits.imageBytes || bytes.toString('base64') !== data) return false
  if (prefix[1] === 'jpeg') return bytes.readUInt16BE() === 0xffd8 && bytes[2] === 0xff && bytes.readUInt16BE(bytes.length-2) === 0xffd9
  return bytes.subarray(0,16).toString('hex') === '89504e470d0a1a0a0000000d49484452'
    && bytes.subarray(-12).toString('hex') === '0000000049454e44ae426082'
}

export function validateImages(images) {
  if (images === undefined) return
  check(Array.isArray(images) && images.length > 0 && images.length <= limits.images && images.every(validImage),
    '图片无效。每次最多发送 4 张处理后的 PNG 或 JPEG，每张不超过 2 MiB。')
}

export function validateProjectIds(input) {
  if (input.projectId !== undefined) {
    check(typeof input.projectId === 'string' && /^[a-f0-9]{64}$/.test(input.projectId), '项目标识无效。')
  }
  const ids = input.additionalProjectIds
  if (ids !== undefined) {
    check(input.projectId && Array.isArray(ids)
      && ids.every(id => typeof id === 'string' && /^[a-f0-9]{64}$/.test(id))
      && new Set([input.projectId, ...ids]).size === ids.length + 1, '附加目录无效或重复。')
  }
}

export function validateChat(input, max = limits.prompt) {
  fields(input, ['id', 'profile', 'prompt', 'images', 'effort', 'model', 'route', 'revision', 'projectId',
    'additionalProjectIds', 'mode', 'enhancedRoute','fullRoute','handoff','runId','goalLimit','goalPersistent','retryAnalysis'])
  validateImages(input.images)
  check(input.goalPersistent===undefined || (typeof input.goalPersistent==='boolean' && input.goalLimit!==undefined),'持续执行需要启用目标模式。')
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
  if (input.mode!=='enhanced') check(input.enhancedRoute===undefined)
  if (input.mode!=='full') check(input.fullRoute===undefined)
  if (isElevatedMode(input.mode)) {
    const route=input.fullRoute ?? input.enhancedRoute
    check(typeof route==='string' && /^[a-f0-9]{64}$/.test(route),
      '请先核对'+permissionModes[input.mode]+'使用的服务商。')
  }
  validateProjectIds(input)
  chatId(input.id)
  if (input.retryAnalysis!==undefined) {
    check(typeof input.retryAnalysis==='string' && /^[0-9a-f]{64}$/.test(input.retryAnalysis) &&
      input.revision>0 && input.route && input.prompt==='' && !input.images && !input.handoff &&
      input.goalLimit===undefined && input.mode && input.mode!=='chat','重新分析需要已保存的工具对话。')
  } else check(typeof input.prompt === 'string' && input.prompt.trim() && input.prompt.length <= max,
    '请输入问题，单条上限为 ' + max.toLocaleString('en-US') + ' 个字符。')
  check(input.model === '' || modelName(input.model), '模型名称不正确。')
  check(input.effort === '' || efforts.includes(input.effort), '推理强度不正确。')
  check(Number.isSafeInteger(input.revision) && input.revision >= 0)
  check(typeof input.route === 'string' && input.route.length <= 266)
}

function httpStatus(info) {
  return info && typeof info === 'object' ? Object.values(info)[0]?.httpStatusCode : null
}

function sessionCallLimit(limit) {
  const failure = new WebError('已达' + sessionLimitLabel(limit) + '，请交接到新线程或新建对话继续。',502,'sessionCallLimit')
  failure.sessionLimit = limit
  return failure
}

// The CLI can wrap an invalid request in a string classified as "other".
// Only match known thread errors. Never forward the relay's raw message.
function relayFailure({codexErrorInfo:info, message},profile) {
  if (info != null && info !== 'other' && info !== 'badRequest' && httpStatus(info) !== 400) return
  if (typeof message !== 'string' || message.length > 8192) return
  message = message.trim().replace(/^Error running remote compact task:\s*/, '')
  if (message.startsWith('{')) {
    let body
    try { body = JSON.parse(message) } catch { return }
    if (body.status != null && body.status !== 400) return
    const error = body.error
    if ([error?.code,error?.type].some(value=>value != null && value !== 'invalid_request_error')) return
    // Only Pirten defines this field for us. Other relays keep their existing
    // error handling even if they use the same field for something else.
    if (isPirtenProfile(profile) && Object.hasOwn(body,'repair_code')) {
      if (body.repair_code !== 'session_calls_limit') return
      const count = typeof error?.message === 'string' && error.message.match(/已达到?\s*([1-9]\d{0,5})\s*(?:次|轮)上限/)
      return sessionCallLimit(count ? Number(count[1]) : true)
    }
    if (typeof error?.message !== 'string') return
    message = error.message.trim()
  }
  // Generic messages and older Pirten responses.
  message = message.replace(/[。.]$/, '').replace(/[（(][^()（）\n]*[）)]$/, '')
    .replace(/[，,。]\s*请(?:直接)?新开(?:一个)?会话继续$/, '')
  // Pirten may append several sentences about counting and scoring. Only
  // ignore them after an explicit, complete instruction to start a new chat.
  // Keep the actual limit fully anchored and the status/code checks above.
  const limitMessage = message.split(/[，,。]\s*请(?:直接)?新开(?:一个)?会话继续[。.]/,1)[0]
  const match = limitMessage.match(/^本会话累计调用已达到?\s*([1-9]\d{0,5})\s*次上限$/)
    ?? limitMessage.match(/^当前会话已达到?\s*([1-9]\d{0,5})\s*轮上限$/)
  if (match) return sessionCallLimit(Number(match[1]))
  if (/^(?:本站|(?:当前)?(?:中转站|服务商))?不支持上下文压缩$/.test(message)) {
    const failure = new WebError('中转站不支持上下文压缩，请交接到新线程或新建对话继续。',502,'compactionUnsupported')
    failure.compactionUnsupported = true
    return failure
  }
}

export function turnError(error, images = false, profile) {
  const relay = relayFailure(error ?? {},profile)
  if (relay) return relay
  const info=error?.codexErrorInfo
  const status=httpStatus(info)
  const code=info==='rateLimitExceeded' || status===429 ? 'rateLimit' :
    info==='unauthorized' || status===401 || status===403 ? 'auth' :
    info==='contextWindowExceeded'?'context':status===413?'payload':
    typeof info==='string' && /LimitExceeded|BudgetExceeded/.test(info)?'quota':
    status===408 || status>=500 || info==='serverOverloaded'?'unavailable':undefined
  return new WebError(turnFailure(info,images),502,code)
}

export function turnFailure(info, images = false) {
  const status = httpStatus(info)
  if (info === 'unauthorized' || [401,403].includes(status)) return '中转站拒绝了认证，请在本机检查该配置的登录状态或权限。'
  if (status === 429 || info === 'rateLimitExceeded') return '请求过于频繁，请稍后重试或切换配置。'
  if (status === 413) return '服务商拒绝了过大的请求，请减少附件或交接后再发送。'
  if (status === 408 || status === 504) return '服务商响应超时，请核对已完成的操作后继续。'
  if (info === 'cyberPolicy' || info === 'contentPolicyViolation') return '服务商拒绝了本次内容，请核对请求。'
  if (info === 'modelNotFound' || status === 404) return '模型或服务地址不可用，请检查配置。'
  if (info === 'contextWindowExceeded') return '对话超出模型上下文限制，请新建对话。'
  if (info === 'badRequest' || status === 400) return images
    ? '服务拒绝了带图请求，请检查模型是否支持图片输入及服务商的大小限制。'
    : '服务不接受当前参数，请检查模型和推理强度。'
  if (typeof info === 'string' && /LimitExceeded|BudgetExceeded/.test(info)) return '当前配置的用量已达上限。'
  if (status >= 500 || info === 'serverOverloaded') return '中转服务暂不可用，请稍后重试。'
  return 'Codex 未完成回答，请检查中转站连接、配置和可用额度。'
}
