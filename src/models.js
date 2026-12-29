import { check, endpoint, fields, modelName, WebError } from './validation.js'
import { managed, savedKey, validateKey } from './credentials.js'

// Custom gateways can serve IDs outside the CLI catalog. Only an explicit
// negative declaration for the selected model should block an upload.
export async function checkImageModel(rpc, provider, model) {
  const result = await rpc.call('model/list',{modelProvider:provider,limit:100,includeHidden:true}).catch(()=>null)
  const info = result?.data?.find(item=>(item.model || item.id)===model)
  const modes = info?.inputModalities
  check(!Array.isArray(modes) || !modes.length || modes.includes('image'),
    '当前模型不支持图片输入，请切换模型或移除图片。')
}

export function confirmedUrl(input, provider) {
  const url = input.url === undefined ? provider?.url : endpoint(input.url)
  check(url && new URL(url).host === input.confirmHost, '请核对并确认 API 主机。')
  return url
}

async function gatewayModels(url, key, signal) {
  const controller = new AbortController()
  try {
    const response = await fetch(url + '/models', {
      redirect: 'error',
      headers: { Accept: 'application/json', ...(key ? { Authorization: 'Bearer ' + key } : {}) },
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(8000), signal].filter(Boolean))
    })
    if ([401, 403].includes(response.status)) throw new WebError('服务商拒绝认证，请检查 API Key 和权限。', 502)
    check(response.ok, '服务商未提供可用的 /models 接口，可手动输入模型。', 502)
    let size = 0
    const chunks = []
    for await (const chunk of response.body) {
      size += chunk.length
      check(size <= 2 * 1024 * 1024, '模型列表过大，可手动输入模型。', 502)
      chunks.push(chunk)
    }
    const result = JSON.parse(Buffer.concat(chunks))
    check(Array.isArray(result?.data), '无法识别服务商的模型列表，可手动输入模型。', 502)
    const models = new Set()
    for (const item of result.data) {
      if (modelName(item?.id) && (!key || !item.id.includes(key))) models.add(item.id)
      if (models.size === 1000) break
    }
    check(models.size, '服务商没有返回可选模型，可手动输入模型。', 502)
    return { source: 'gateway', models: [...models].sort() }
  } catch (error) {
    if (error instanceof WebError) throw error
    throw new WebError('无法获取模型，请检查 API 地址和网络，或手动输入。', 502)
  } finally { controller.abort() }
}

// A new profile has no CODEX_HOME. Never fall back to another profile's key or model list.
export function previewModels(preview, signal) {
  fields(preview, ['url', 'confirmHost', 'apiKey'])
  const url = confirmedUrl(preview)
  return gatewayModels(url, preview.apiKey === undefined ? null : validateKey(preview.apiKey), signal)
}

export async function listModels(body, provider, rpc, home, signal, cliOnly) {
  fields(body, ['profile', 'provider', 'preview'])
  if (body.preview !== undefined) {
    const preview = body.preview
    fields(preview, ['url', 'confirmHost', 'apiKey', 'route'])
    if (preview.url === undefined) {
      check(provider?.editable && preview.route === provider.route, '连接已变化，请刷新配置后再获取模型。', 409)
    }
    const url = confirmedUrl(preview, provider)
    // Unsaved destinations never receive a key from disk.
    check(!cliOnly,'此配置仅使用 CLI，请保存后获取模型或手动输入。')
    return gatewayModels(url, preview.apiKey === undefined ? null : validateKey(preview.apiKey), signal)
  }
  check(provider, '服务商不存在，请刷新配置。', 409)
  let warning
  if (!cliOnly && provider.url && (provider.mode === 'none' || managed(provider.envKey))) {
    const key = managed(provider.envKey) ? await savedKey(home, body.profile, provider) : null
    check(!managed(provider.envKey) || key, '请先为此服务商配置 API Key。', 409)
    try { return await gatewayModels(provider.url, key, signal) }
    catch (error) {
      if (signal?.aborted || !(error instanceof WebError)) throw error
      warning = error.message
    }
  }
  const models = new Set()
  let cursor
  for (let page = 0; page < 10; page++) {
    const result = await rpc.call('model/list', { modelProvider: provider.id, limit: 100, cursor },
      'CLI 无法获取模型列表，可手动输入模型。')
    check(Array.isArray(result?.data), 'CLI 未提供模型列表，可手动输入模型。', 502)
    for (const item of result.data) {
      const id = item?.model || item?.id
      if (!item?.hidden && modelName(id)) models.add(id)
    }
    if (!result.nextCursor || cursor === result.nextCursor) break
    cursor = result.nextCursor
  }
  return { source: 'cli', models: [...models], warning }
}
