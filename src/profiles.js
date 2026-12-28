import { createHash, randomBytes } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { check, fields, modelName, profileName, efforts, origin, endpoint, settingsChanges } from './validation.js'
import { canWrite, managed, matchesKey, newKeyName, profileHome, profileStamp, savedKey, withKeyUpdate } from './credentials.js'
import { confirmedUrl, listModels } from './models.js'

const execute = promisify(execFile)

export async function openInVSCode(file, {cwd, env}) {
  const options = {cwd, env, timeout: 10000, maxBuffer: 65536}
  if (process.platform === 'darwin') {
    // Finder launches may not have "code" on PATH. The bundle ID survives app renames.
    try { return await execute('/usr/bin/open', ['-b', 'com.microsoft.VSCode', file], options) }
    catch (error) { if (error.killed) throw error }
  }
  // The CLI can also open an unsaved buffer for a new profile with no config.toml.
  await execute('code', [file], options)
}

export function threadInfo(thread) {
  return {
    model: modelName(thread.model) ? thread.model : '',
    effort: efforts.includes(thread.reasoningEffort) ? thread.reasoningEffort : '',
    provider: profileName(thread.modelProvider) ? thread.modelProvider : ''
  }
}

export async function providerData(rpc) {
  const result = await rpc.call('modelProvider/list', {}, '无法取得服务商摘要，请确认 Codex CLI 支持 modelProvider/list。')
  check(Array.isArray(result?.data), 'CLI 返回的服务商摘要不完整，请检查 CLI 版本。', 502)
  const providers = result.data.filter(item => profileName(item?.id)).map(item => {
    const custom = item.settings?.type === 'customGateway'
    const auth = custom ? item.settings.auth : null
    const mode = auth?.mode || 'cli'
    const envKey = mode === 'environmentVariable' ? auth.envKey : null
    const host = origin(item.baseUrl)
    const url = host ? endpoint(item.baseUrl) : null
    const id = item.id
    // Dotted config paths must address a single, editable provider table.
    const editable = Boolean(item.canEdit && custom && !id.includes('.') && ['none','environmentVariable'].includes(mode))
    const name = typeof item.name === 'string' && /^[\p{L}\p{N} ._-]{1,60}$/u.test(item.name)
      && !/sk-|bearer|eyJ/i.test(item.name) ? item.name : id
    const identity = [id, item.baseUrl]
    if (envKey) identity.push(envKey)
    const route = createHash('sha256').update(JSON.stringify(identity)).digest('hex')
    return { id, name, host, url, editable, route, mode, envKey }
  })
  return { providers, defaultProvider: result.defaultProviderId, canChangeDefault: result.canChangeDefault === true }
}

async function summary(home, profile, provider) {
  const { id, name, host, editable, route, mode, envKey } = provider
  let keyMode = mode === 'none' ? 'none' : mode === 'environmentVariable' ? 'variable' : 'cli'
  if (managed(envKey)) {
    if (!matchesKey(profile, provider)) keyMode = 'mismatch'
    else keyMode = await savedKey(home, profile, provider).catch(() => null) ? 'saved' : 'missing'
  }
  return { id, name, host, editable, route, keyMode }
}

function connectionEdits(profile, input, provider, changes, providers, canChangeDefault) {
  fields(input, ['create', 'id', 'route', 'url', 'confirmHost', 'apiKey', 'name'])
  const creating = input.create === true
  if (creating) {
    check(canChangeDefault && !input.id && !input.route && !changes.provider, '当前配置不支持添加默认服务商。')
    check(typeof input.name === 'string' && /^[\p{L}\p{N}][\p{L}\p{N} ._-]{0,59}$/u.test(input.name)
      && !/sk-|bearer|eyJ/i.test(input.name), '请填写简短的服务商名称，勿包含密钥。')
    check(!providers.some(p => p.name === input.name), '该服务商名称已存在，请换一个名称。')
    check(input.apiKey !== null)
    provider = null
  } else {
    check(provider?.editable && provider.id === input.id && provider.route === input.route,
      '连接已变化或由 CLI 管理，请刷新或新建配置。', 409)
    check(input.url !== undefined || input.apiKey !== undefined, '请先修改地址或 API Key。')
  }
  const url = confirmedUrl(input, provider)
  const replacing = input.apiKey !== undefined
  if (!creating && url !== provider.url && provider.mode !== 'none') {
    check(input.apiKey, '更换地址需要重新填写 API Key，原凭证不会转发。')
  }
  if (input.apiKey === null) check(managed(provider?.envKey), '仅能清除由网页保存的 API Key。')
  const id = provider?.id ?? 'desk-' + randomBytes(8).toString('hex')
  const name = input.apiKey ? newKeyName(profile, id, url) : null
  check(!replacing || name || input.apiKey === null, 'API Key 不能为空。')
  const edits = []
  function edit(key, value) { edits.push({ keyPath: 'model_providers.' + id + key, value, mergeStrategy: 'replace' }) }
  if (creating) {
    edit('', { name: input.name, base_url: url, wire_api: 'responses', ...(name ? {env_key: name} : {}) })
    edits.push({keyPath:'model_provider', value:id, mergeStrategy:'replace'})
  } else {
    if (input.url !== undefined) edit('.base_url', url)
    if (replacing) edit('.env_key', name)
  }
  const previous = provider?.envKey
  check(!replacing || !managed(previous) || !providers.some(p => p.id !== id && p.envKey === previous),
    '此 Key 同时被多个服务商引用，请先在 CLI 中解除共享。', 409)
  return { edits, replacing, previous, name }
}

export async function manageProfile(action, body, rpc, env, signal, project, policy) {
  const { profile } = body
  const home = profileHome(profile, env)
  const writable = await canWrite(home)
  if (['save','endpoint'].includes(action)) check(writable, '该配置为共享链接或受限文件，请在 codex-profile 中单独管理。', 409)
  await rpc.initialize()
  if (action === 'defaults') {
    fields(body, ['profile','projectId'])
    const version = await profileStamp(home)
    const configured = await rpc.displayConfig(project?.path)
    const model = configured.model || threadInfo(await rpc.thread()).model
    const { providers, defaultProvider } = await providerData(rpc)
    const provider = providers.find(p => p.id === defaultProvider)
    return { model, effort: configured.effort, writable, version,
      connection: provider && await summary(home, profile, provider) }
  }
  const { providers, canChangeDefault, defaultProvider } = await providerData(rpc)
  const find = id => providers.find(p => p.id === id)
  if (action === 'models') {
    return listModels(body, find(body.provider ?? defaultProvider), rpc, home, signal, policy.cliModels)
  }
  if (action === 'settings') {
    fields(body, ['profile'])
    const configured = await rpc.displayConfig()
    const current = configured.model
      ? { ...configured, provider: defaultProvider } : threadInfo(await rpc.thread())
    const summaries = await Promise.all(providers.map(p => summary(home, profile, p)))
    return { ...current, verbosity: configured.verbosity, writable, canChangeDefault, providers: summaries }
  }
  let { changes, connection } = body
  if (action === 'endpoint') {
    // Compatibility with older pages. They cannot confirm replacement credentials.
    fields(body, ['profile', 'provider', 'url', 'confirmHost'])
    const provider = find(body.provider)
    check(provider?.editable && provider.mode === 'none', '请刷新网页并重新配置服务商。', 409)
    connection = {id: provider.id, route: provider.route, url: body.url, confirmHost: body.confirmHost}
    changes = {}
  } else {
    check(action === 'save')
    fields(body, ['profile', 'changes', 'connection', 'version'])
  }
  fields(changes, ['model', 'effort', 'verbosity', 'provider'])
  const selected = find(action === 'endpoint' ? body.provider : changes.provider ?? defaultProvider)
  const update = connection === undefined ? null
    : connectionEdits(profile, connection, selected, changes, providers, canChangeDefault)
  const edits = update?.edits ?? []
  if (!update || Object.keys(changes).length) edits.push(...settingsChanges(changes, providers, canChangeDefault))
  async function commit() {
    const response = await rpc.call('config/batchWrite', { edits }, 'Codex 未能保存，请检查配置权限和选项。')
    check(['ok', 'okOverridden'].includes(response.status), 'Codex 未确认写入。', 502)
    return { saved: true, overridden: response.status === 'okOverridden' }
  }
  if (body.version !== undefined) {
    check(typeof body.version === 'string' && body.version === await profileStamp(home),
      '配置已在其他窗口或终端修改。请重新读取，核对后再保存。', 409, 'staleConfig')
  }
  return update?.replacing ? withKeyUpdate(home, update.previous, update.name, connection.apiKey, commit) : commit()
}
