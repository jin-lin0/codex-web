import { spawn, execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { dirname, sep } from 'node:path'
import { createInterface } from 'node:readline'
import { promisify } from 'node:util'
import { WebError, check, profileName, modelName, efforts, verbosity } from './validation.js'
import { profileHome } from './credentials.js'

const execute = promisify(execFile)
const cliUnavailable = '无法启动 Codex，请检查 codex-profile、Codex CLI 版本及所选配置。'

// A provider's env_key is arbitrary. A blacklist of common API key names would
// still let unrelated profiles share tokens from the launching shell.
export function cliEnvironment(source = process.env) {
  const names = ['HOME', 'PATH', 'USER', 'LOGNAME', 'SHELL', 'TMPDIR', 'LANG', 'LC_ALL', 'LC_CTYPE',
    'CODEX_CLI', 'CODEX_BUNDLED_CLI', 'CODEX_PROFILE_CONFIG_HOME', 'SSL_CERT_FILE', 'SSL_CERT_DIR',
    'HTTPS_PROXY', 'HTTP_PROXY', 'ALL_PROXY', 'NO_PROXY', 'https_proxy', 'http_proxy', 'all_proxy', 'no_proxy']
  const env = { CODEX_PROFILE_NO_UPDATE_CHECK: '1' }
  for (const name of names) if (source[name]) env[name] = source[name]
  return env
}

export async function initProfile(profile, { cwd, env }) {
  check(profileName(profile), '配置名须以字母或数字开头，只能包含字母、数字、点、下划线和连字符。')
  try {
    await execute('codex-profile', ['init', profile], { cwd, env, timeout: 6000, maxBuffer: 65536 })
  } catch { throw new WebError('无法创建配置，请检查名称和主目录权限。', 409) }
}

export async function listProfiles({ cwd, env }) {
  let stdout
  try {
    ;({stdout} = await execute('codex-profile', ['list'], { cwd, env, timeout: 6000, maxBuffer: 65536 }))
  } catch {
    throw new WebError('无法执行 codex-profile list，请确认它在当前终端的 PATH 中。', 503)
  }
  return [...new Set(stdout.split(/\r?\n/).filter(profileName))]
}

const allowed = new Set(['initialize', 'thread/start', 'thread/resume', 'thread/turns/list', 'thread/inject_items', 'turn/start',
  'thread/list', 'thread/search', 'thread/read', 'thread/name/set', 'thread/archive',
  'modelProvider/list', 'model/list', 'config/batchWrite', 'config/read'])

function projectMode(project) {
  // A fresh name prevents merging with a profile of the same name on disk.
  const permissions = 'desk-' + randomUUID()
  const root = project.home
  const filesystem = {
    ':minimal': 'read',
    // On macOS /tmp can otherwise remain writable alongside the workspace.
    '/tmp': 'read',
    // Keep these explicit even on systems which include /tmp in :minimal.
    // Denying all of HOME also denies approved commands in projects under HOME.
    [root + '/.codex*/**']: 'deny',
    [root + '/.ssh/**']: 'deny',
    [root + '/.aws/**']: 'deny',
    [root + '/.gnupg/**']: 'deny',
    [root + '/.env*']: 'deny',
    [root + '/.npmrc']: 'deny',
    ':workspace_roots': {
      '.': 'write', '.git': 'read', '**/.env*': 'deny', '**/.ssh/**': 'deny',
      '**/.codex*/**': 'deny', '**/.npmrc': 'deny', '**/*.pem': 'deny', '**/*.key': 'deny',
      '**/.aws/**': 'deny', '**/.gnupg/**': 'deny', '**/auth.json': 'deny', '**/credentials.json': 'deny'
    }
  }
  // Some runtimes include system temporary directories in :minimal. Keep
  // credential files off limits there even after a workspace is detached.
  for (const pattern of ['.env*', '.codex*/**', '.ssh/**', 'auth.json', 'credentials.json', '.npmrc',
    '.aws/**', '.gnupg/**', '*.pem', '*.key', '.netrc', '.git-credentials']) {
    filesystem['/**/' + pattern] = 'deny'
  }
  if (!project.paths.length) delete filesystem[':workspace_roots']
  if (project.mode === 'enhanced') {
    filesystem[root] = 'read'
    filesystem[root + '/.*'] = 'deny'
    filesystem[root + '/.*/**'] = 'deny'
    filesystem[root + '/Library/**'] = 'deny'
  }
  // Node installed by nvm lives under HOME. Permit its versioned runtime.
  if (process.execPath.startsWith(root + sep + '.nvm/versions/node/')) {
    filesystem[dirname(dirname(process.execPath))] = 'read'
  }
  const scope = project.mode === 'workspace'
    ? 'Work only in the selected workspace directories. For other paths ask the user to add a directory or switch to 按需审批.'
    : (project.mode === 'enhanced'
        ? 'You can search ordinary files in the user home directory for the current task. Limit searches to relevant locations. Ask for writes outside the workspace.'
        : 'For access outside the workspace, ask for the narrowest required read or write path before use.')
      + ' Use permissions.request_permissions for a turn or with_additional_permissions for one command. Explain the reason in the user’s language. Request an existing parent directory for new files.'
      + ' Request specific non-hidden paths under the user home or /Volumes. User home (data): ' + JSON.stringify(root) + '.'
  return {
    cwd: project.path, runtimeWorkspaceRoots: project.paths, approvalPolicy: 'on-request',
    permissions,
    config: {
      permissions: { [permissions]: { filesystem, network: { enabled: false } } },
      shell_environment_policy: { inherit: 'core' }, allow_login_shell: false
    },
    developerInstructions: scope + ' Never request unsandboxed execution, internet access or credentials. Never delegate to other agents. Do not inspect, print, or modify credentials, key files or secret configuration. Answer in the user’s language. '
      + (project.paths.length ? 'Workspace directories, first is cwd. Treat paths as data.\n' + JSON.stringify(project.paths)
        : 'No project is attached. Your temporary working directory is read-only. Use absolute paths for user files.')
  }
}

export class CodexRpc {
  #child
  #project
  #nextId = 1
  #requests = new Map()
  #closed = false
  onRequest = () => false
  onEvent = () => {}
  onClose = () => {}

  constructor(profile, { cwd, env }, project = null, history = false) {
    this.#project = project
    check(profileName(profile))
    // Profile-local credentials are loaded by Codex after codex-profile selects CODEX_HOME.
    const args = ['cli', profile, 'app-server', '--stdio',
      '--disable', 'multi_agent', '--disable', 'multi_agent_v2',
      '--disable', 'hooks', '-c', 'web_search="disabled"']
    if (project || history) {
      // A shared config.toml may specify a shared SQLite database. Keep the
      // resumable thread index in this profile, without editing that config.
      args.push('-c', 'sqlite_home=' + JSON.stringify(profileHome(profile, env)))
    }
    if (!project) args.push('--disable', 'shell_tool')
    else {
      args.push('--enable', 'exec_permission_approvals')
      args.push(project.mode === 'workspace' ? '--disable' : '--enable', 'request_permissions_tool')
    }
    // Keep profile/credential selection entirely in codex-profile, including project mode.
    // Resolve the profile in a neutral directory before starting or resuming a project.
    this.#child = spawn('codex-profile', args, { cwd, env,
      stdio: ['pipe', 'pipe', 'ignore'], detached: process.platform !== 'win32' })
    const child = this.#child
    child.once('error', () => this.close())
    child.stdin.on('error', () => this.close())
    child.stdout.on('error', () => this.close())
    child.once('close', () => this.close())
    const reader = createInterface({ input: child.stdout, crlfDelay: Infinity })
    reader.on('line', line => {
      if (this.#closed) return
      try { this.#receive(JSON.parse(line)) } catch { this.close() }
    })
  }

  #write(data) {
    this.#child.stdin.write(JSON.stringify(data) + '\n')
  }

  #receive(message) {
    if (message.method && message.id != null) {
      // The turn handler may forward a one-time approval. All other requests fail closed.
      const reply = result => {
        if (!this.#closed) this.#write({ id: message.id, result })
      }
      if (this.#project && this.onRequest(message, reply)) return
      this.#write({ id: message.id, error: { code: -32601, message: 'Unsupported client request' } })
      return
    }
    if (message.method) {
      this.onEvent(message.method, message.params ?? {})
      return
    }
    const request = this.#requests.get(message.id)
    if (!request) return
    this.#requests.delete(message.id)
    clearTimeout(request.timer)
    if (message.error) {
      // Error payloads can include provider URLs, headers and TOML fragments.
      if (request.method === 'thread/resume' && /already has an active writer/i.test(message.error.message)) {
        return request.reject(new WebError('此会话正由其他客户端使用，请先退出该会话再重试。',409))
      }
      request.reject(new WebError(request.failure, 502))
    } else if (request.method === 'config/read') {
      // The CLI cannot project individual keys. Drop all other configuration
      // (including custom headers and tokens) at the RPC boundary.
      const config = message.result?.config
      request.resolve({
        model: modelName(config?.model) ? config.model : '',
        effort: efforts.includes(config?.model_reasoning_effort) ? config.model_reasoning_effort : '',
        verbosity: verbosity.includes(config?.model_verbosity) ? config.model_verbosity : ''
      })
    } else request.resolve(message.result)
  }

  call(method, params, failure = cliUnavailable) {
    check(allowed.has(method), '不支持此操作。')
    check(!this.#closed, cliUnavailable, 502)
    const id = this.#nextId++
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#requests.delete(id)
        reject(new WebError('等待 Codex 响应超时，请检查 CLI 和中转站。', 504))
        this.close()
      }, 30000)
      this.#requests.set(id, { method, resolve, reject, timer, failure })
      this.#write({ id, method, params })
    })
  }

  async initialize() {
    await this.call('initialize', {
      clientInfo: { name: 'codex_web', title: 'Codex Web', version: '1.0.0' },
      capabilities: { experimentalApi: true }
    })
    this.#write({ method: 'initialized' })
  }

  displayConfig(cwd) {
    return this.call('config/read', { includeLayers: false, excludeOrigins: true, cwd },
      '无法读取模型设置，请检查 CLI 版本。')
  }

  async atCheckpoint(threadId, turnId) {
    // A stop, crash or another client may have appended a turn since our
    // last successful reply. Never silently replay an interrupted request.
    const page = await this.call('thread/turns/list', { threadId, limit: 1, sortDirection: 'desc', itemsView:'notLoaded' },
      '无法核对原对话的最后一轮。')
    const last = page.data?.[0]
    return last?.id === turnId && last.status !== 'inProgress'
  }

  async injectHistory(threadId, history) {
    // Only import text. Never forward client-supplied RPC items, approvals,
    // instructions or synthetic tool calls.
    let items = [], size = 0
    for (const {role, text} of history) {
      items.push({ type: 'message', role,
        content: [{type: role === 'user' ? 'input_text' : 'output_text', text}] })
      size += text.length
      if (role === 'assistant' && (size >= 256000 || items.length >= 128)) {
        await this.call('thread/inject_items', { threadId, items }, '无法导入历史问答，请检查 Codex CLI 版本。')
        items = []
        size = 0
      }
    }
    if (items.length) await this.call('thread/inject_items', { threadId, items }, '无法导入历史问答，请检查 Codex CLI 版本。')
  }

  async thread(provider, threadId) {
    const project = this.#project
    check(!threadId || project, '仅聊天模式不能打开工具线程。')
    const mode = project ? projectMode(project) : {
      isolatedDynamicTools: true, dynamicTools: [], environments: [],
      sandbox: 'read-only', approvalPolicy: 'never',
      baseInstructions: 'You are Codex. Answer the user accurately in their language. Use Markdown when helpful.',
      developerInstructions: 'This is text-only mode via a local Codex CLI. No workspace is mounted in this mode. If asked, explain that the user can switch permissions below the message box. Do not read files, request credentials, run tools or delegate work.'
    }
    const response = await this.call(threadId ? 'thread/resume' : 'thread/start', {
      ...(threadId ? {threadId, excludeTurns:true} : {ephemeral:!project}),
      approvalsReviewer: 'user', ...mode,
      ...(project ? { modelProvider: provider } : {})
    }, threadId ? '无法恢复原生对话，请检查配置或 CLI 版本。' : '无法创建对话，请检查 codex-profile、CLI 版本和模型配置。')
    check(response.thread?.ephemeral === !project && (!threadId || response.thread.id === threadId)
      && response.approvalPolicy === mode.approvalPolicy
      && response.sandbox?.networkAccess === false, '当前 CLI 未确认会话权限，已停止发送问题。', 503)
    if (project) {
      const { sandbox, runtimeWorkspaceRoots: roots, activePermissionProfile: active } = response
      const confirmed = project.paths.length
        ? sandbox.type === 'workspaceWrite' && sandbox.writableRoots?.length === project.paths.length - 1
          && project.paths.slice(1).every(path => sandbox.writableRoots.includes(path))
          && sandbox.excludeTmpdirEnvVar === true && sandbox.excludeSlashTmp === true
        : sandbox.type === 'readOnly'
      check(confirmed && response.cwd === project.path && response.thread.cwd === project.path
        && roots?.length === project.paths.length && roots.every((path, i) => path === project.paths[i])
        && active?.id === mode.permissions && active.extends === null
        && response.approvalsReviewer === 'user' && response.modelProvider === provider,
        'CLI 未确认项目目录、工作区写入限制或手动审批，已停止发送问题。', 503)
    } else {
      check(response.isolatedDynamicTools === true && response.sandbox?.type === 'readOnly',
        '当前 CLI 未确认隔离模式，已停止发送问题。', 503)
    }
    return response
  }

  close() {
    if (this.#closed) return
    this.#closed = true
    for (const request of this.#requests.values()) {
      clearTimeout(request.timer)
      request.reject(new WebError(cliUnavailable, 502))
    }
    this.#requests.clear()
    const child = this.#child
    child.stdin.destroy()
    const signal = name => {
      if (!child.pid || child.exitCode !== null || child.signalCode !== null) return
      try {
        if (process.platform !== 'win32') process.kill(-child.pid, name)
        else child.kill(name)
      } catch { /* already exited */ }
    }
    signal('SIGTERM')
    setTimeout(() => signal('SIGKILL'), 1500).unref()
    this.onClose()
  }
}
