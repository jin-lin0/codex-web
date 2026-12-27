import { lstat, realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { manageProfile, openInVSCode, providerData, threadInfo } from './profiles.js'
import { CodexRpc, listProfiles, cliEnvironment, initProfile } from './rpc.js'
import { canWrite, checkHome, managed, matchesKey, profileHome, profileSnapshot, profileStamp, validateKey } from './credentials.js'
import { confirmedUrl, previewModels } from './models.js'
import { runTurn } from './turn.js'
import { checkThreadHome, checkThreadPath, readThread, saveThread, supplements } from './threads.js'
import { conversationRoute, History, readNative, textHistory } from './history.js'
import { Projects } from './projects.js'
import { defaultMode, providerNote } from '../public/rules.js'
import { check, fields, chatId, profileName, settingsChanges, validateChat, WebError } from './validation.js'

const maxLive = 6
const idleMs = 20 * 60 * 1000
const routeNotice = '配置、项目、服务商、地址或 API Key 已改变。为保护历史消息，请新建对话。'

export class Desk {
  #options
  #projects
  #sessions = new Map()
  #history = new History(this.#sessions)
  #historyBusy = new Set()
  #settings = new Set()
  #writing = new Set()
  #creating = new Set()
  #summaries = new Map()
  #stopped = false

  constructor(options) {
    this.#options = { ...options, env: cliEnvironment(options.env) }
    this.#projects = new Projects(options)
  }

  projects() { return this.#projects.list() }

  selectProject(body, signal) { return this.#projects.select(body, signal) }

  async #resolveProject(id) {
    try { return await this.#projects.resolve(id) }
    catch (error) {
      for (const [chatId, session] of this.#sessions) {
        if (session.projectId !== id && !session.additional.includes(id)) continue
        session.stopReason = error
        this.forget(chatId)
      }
      throw error
    }
  }

  async #workspace(primary, additional = []) {
    if (!primary) return null
    const ids = [primary, ...additional]
    const projects = await Promise.all(ids.map(id => this.#resolveProject(id)))
    const refs = projects.map(({id,name})=>({id,name}))
    return { ...projects[0], ids, paths: projects.map(item => item.path),ref:{...refs[0],extra:refs.slice(1)} }
  }

  async decide(body) {
    fields(body, ['id', 'requestId', 'decision'])
    chatId(body.id)
    chatId(body.requestId)
    const session = this.#sessions.get(body.id)
    const approvals = session?.approvals
    check(approvals, '此审批已失效。', 409)
    if (body.decision === 'accept') {
      await this.#workspace(session.projectId, session.additional)
      check(this.#sessions.get(body.id)?.approvals === approvals, '此审批已失效。', 409)
    }
    approvals.decide(body.requestId, body.decision)
    return { ok: true }
  }

  async profiles() { return listProfiles(this.#options) }

  async createProfile(body) {
    fields(body, ['profile', 'connection', 'changes'])
    const { profile, connection, changes } = body
    check(profileName(profile), '请输入有效的配置名。')
    // Validate the entire draft before codex-profile creates anything.
    if (connection !== undefined) {
      fields(connection, ['url','confirmHost','apiKey'])
      confirmedUrl(connection)
      if (connection.apiKey !== undefined) validateKey(connection.apiKey)
      fields(changes, ['model','effort','verbosity'])
      check(changes.model, '请选择默认模型。')
      settingsChanges(changes, [], false)
    } else check(changes === undefined)
    const name = profile.toLowerCase()
    const home = profileHome(profile, this.#options.env)
    check(!this.#creating.has(name), '正在创建同名配置。', 409)
    this.#creating.add(name)
    try {
      const names = await this.profiles()
      check(!names.some(item => item.toLowerCase() === name), '配置名已存在。', 409)
      const existing = await lstat(home).catch(error => {
        if (error.code !== 'ENOENT') throw error
      })
      check(!existing, '配置目录已存在。', 409)
      await initProfile(profile, this.#options)
      if (connection === undefined) return { profile }
      try {
        // Use the normal credential and CLI write path, including rollback on failure.
        const result = await this.#runSettings('save', {profile, changes, version:await profileStamp(home),
          connection:{ ...connection, create:true, name:'API' }})
        return { profile, overridden:result.overridden }
      } catch {
        throw new WebError('配置已创建，连接未保存。请检查后重试。', 409, 'profileCreated')
      }
    } finally { this.#creating.delete(name) }
  }

  async #verify(profile) {
    check(profileName(profile) && (await this.profiles()).includes(profile), '配置不存在，请刷新配置列表。', 404)
    await checkHome(profileHome(profile, this.#options.env))
    check(!this.#stopped, '本地服务正在关闭。', 503)
  }

  async openConfig(body) {
    fields(body, ['profile'])
    const { profile } = body
    await this.#verify(profile)
    const home = profileHome(profile, this.#options.env)
    check(await canWrite(home), '共享或受限的配置文件不可编辑。', 409)
    check(!this.#writing.has(profile), '正在保存配置，请稍后再试。', 409)
    const open = this.#options.openEditor ?? openInVSCode
    try { await open(join(home, 'config.toml'), this.#options) }
    catch { throw new WebError('无法打开 VS Code，请检查安装或 code 命令。', 503) }
    return { ok:true }
  }

  async settings(action, body, signal) {
    if (action === 'models' && body.profile === undefined) {
      fields(body, ['preview'])
      check(!this.#stopped && this.#settings.size < 8, '服务繁忙，请稍后再试。', 429)
      const controller = new AbortController()
      const preview = { close: () => controller.abort() }
      this.#settings.add(preview)
      try {
        return await previewModels(body.preview, signal ? AbortSignal.any([signal,controller.signal]) : controller.signal)
      } finally { this.#settings.delete(preview) }
    }
    if (action === 'settings' || (action === 'defaults' && body.projectId === undefined)) {
      fields(body, action === 'settings' ? ['profile', 'refresh'] : ['profile','projectId'])
      const info = await this.#summary(body.profile, body.refresh === true)
      const { model, effort, writable } = info
      return action === 'defaults' ? {model, effort, writable} : info
    }
    return this.#runSettings(action, body, signal)
  }

  // Loading the composer also warms the settings dialog. Share the in-flight
  // CLI lookup even if one view closes. Only sanitized summaries are cached.
  async #summary(profile, refresh) {
    check(profileName(profile), '配置不存在，请刷新配置列表。', 404)
    const home = profileHome(profile, this.#options.env)
    const stamp = await profileStamp(home)
    check(!this.#writing.has(profile), '正在更新此配置，请稍后再试。', 409)
    const cached = this.#summaries.get(profile)
    if (!refresh && stamp && cached?.stamp === stamp) return cached.result
    const result = this.#runSettings('settings', {profile}).then(info => ({...info, version:stamp}))
    const entry = { stamp, result }
    if (this.#summaries.size >= 32) this.#summaries.delete(this.#summaries.keys().next().value)
    this.#summaries.set(profile, entry)
    try {
      const info = await result
      if (!stamp || stamp !== await profileStamp(home)) entry.stamp = null
      return info
    } catch (error) {
      if (entry === this.#summaries.get(profile)) this.#summaries.delete(profile)
      throw error
    }
  }

  async #runSettings(action, body, signal) {
    const { profile } = body
    const project = action === 'defaults' ? await this.#resolveProject(body.projectId) : null
    await this.#verify(profile)
    check(!signal?.aborted, '已取消。')
    check(!this.#writing.has(profile), '正在更新此配置，请稍后再试。', 409)
    check(this.#settings.size < 8, '操作过于频繁，请稍后再试。', 429)
    const writing = action === 'save' || action === 'endpoint'
    if (writing) {
      for (const item of this.#sessions.values()) {
        check(item.profile !== profile || !item.busy, '此配置正在回答问题，请完成或停止后再保存。', 409)
      }
    }
    const rpc = new CodexRpc(profile, this.#options)
    this.#settings.add(rpc)
    if (writing) {
      this.#writing.add(profile)
      this.#summaries.delete(profile)
    }
    const abort = () => rpc.close()
    if (!writing) signal?.addEventListener('abort', abort, {once:true})
    try {
      const home = profileHome(profile, this.#options.env)
      const turnOptionsOnly = action === 'save' && !body.connection
        && Object.keys(body.changes ?? {}).every(key => key === 'model' || key === 'effort')
      const before = turnOptionsOnly ? await profileSnapshot(home) : null
      const result = await manageProfile(action, body, rpc, this.#options.env, signal, project)
      if (writing) {
        // A confirmed model/effort edit can advance a live thread's config
        // version. Never absorb an unrelated edit or a credential change.
        const after = before && await profileSnapshot(home).catch(() => null)
        for (const [id, item] of this.#sessions) {
          if (item.profile !== profile) continue
          if (after && item.stamp === before.version && before.credentials === after.credentials) {
            item.stamp = after.version
            item.reloadDefaults = true
          } else this.forget(id)
        }
      }
      return result
    } finally {
      signal?.removeEventListener('abort', abort)
      if (writing) this.#writing.delete(profile)
      this.#settings.delete(rpc)
      rpc.close()
    }
  }

  async ask(body, signal, emit) {
    validateChat(body)
    const { profile, id, model, effort, revision, route, projectId, additionalProjectIds: additional = [] } = body
    const mode = body.mode ?? defaultMode(projectId)
    const workspace = await this.#workspace(projectId, additional)
    // Each permission change launches a new sandbox and rechecks the roots.
    const project = mode === 'chat' ? null : {
      ...workspace, mode, path: workspace?.path ?? await realpath(this.#options.cwd),
      paths: workspace?.paths ?? [], home: await realpath(this.#options.env.HOME || homedir())
    }
    await this.#verify(profile)
    // A manual edit must take effect even when the old CLI thread is still live.
    const home = profileHome(profile, this.#options.env)
    await checkThreadHome(home)
    const stamp = await profileStamp(home)
    const saved = await readThread(home,id)
    if (saved?.project !== undefined) check(saved.project?.id === projectId,routeNotice,409,'routeChanged')
    check(!signal.aborted, '已停止。')
    check(!this.#writing.has(profile), '正在更新配置，请稍后重试。', 409)
    let session = this.#sessions.get(id)
    check(!session?.busy && !this.#historyBusy.has(id), '该对话正在使用，请稍后重试。', 409)
    check(!session || session.projectId === projectId, '请新建对话以切换项目。', 409)
    check(!session || session.profile === profile, '请新建对话以切换配置。', 409)
    if (session && (session.stamp !== stamp || session.mode !== mode || session.enhancedRoute !== body.enhancedRoute
      || session.revision !== revision || session.additional.join() !== additional.join())) {
      this.forget(id)
      session = null
    }
    const fresh = !session
    if (fresh) {
      if (this.#sessions.size >= maxLive) {
        const idle = [...this.#sessions].filter(([,s]) => !s.busy).sort((a, b) => a[1].last - b[1].last)
        check(idle.length, '同时进行的对话过多，请稍后重试。', 429)
        this.forget(idle[0][0])
      }
      session = { rpc: new CodexRpc(profile, this.#options, project, true), projectId, additional, project, profile,
        stamp, revision, mode, projectRef:workspace?.ref ?? null, enhancedRoute: body.enhancedRoute }
      this.#sessions.set(id, session)
    }
    clearTimeout(session.timer)
    session.busy = true
    const stop = () => { if (this.#sessions.get(id) === session) this.forget(id) }
    signal.addEventListener('abort', stop, { once: true })
    const { rpc } = session
    try {
      let restored
      emit({ type: 'status', fresh })
      if (fresh) {
        await rpc.initialize()
        const { providers, defaultProvider } = await providerData(rpc)
        const provider = providers.find(item => item.id === defaultProvider)
        check(provider, '当前配置没有可用的默认服务商。', 502)
        if (mode === 'enhanced' && body.enhancedRoute !== provider.route) {
          throw new WebError('增强访问的服务商或凭证已变化，请刷新配置后重新确认。', 409, 'routeChanged')
        }
        if (managed(provider.envKey)) check(matchesKey(profile, provider),
          'API Key 与当前配置或地址不匹配，请在配置管理中重新设置。', 409)
        session.route = conversationRoute(profile,provider,workspace?.id)
        if ((route || revision) && route !== session.route) {
          throw new WebError(routeNotice, 409, 'routeChanged')
        }
        if (saved && saved.route !== session.route) throw new WebError(routeNotice,409,'routeChanged')
        check(!revision || saved,'找不到原对话记录，请刷新列表或新建对话。',409,'historyMissing')
        session.record = saved
        const resume = project && saved?.threadId
        let history
        if (saved) check(saved.revision === revision,'会话已有更新，请从侧栏重新打开后继续。',409,'historyChanged')
        if (resume) {
          await readNative(rpc,home,saved.threadId,defaultProvider)
          check(await rpc.atCheckpoint(saved.threadId,saved.turnId),
            '原生会话已有更新，请从侧栏重新打开后继续。',409,'historyChanged')
        } else if (saved) history = await textHistory(rpc,home,saved)
        // Keep the CLI's resolved defaults separate from per-chat overrides,
        // even if the first message already requests a temporary model.
        const thread = await rpc.thread(defaultProvider, resume ? saved.threadId : undefined)
        if (project) await checkThreadPath(home, thread.thread)
        session.threadId = thread.thread.id
        session.info = threadInfo(thread)
        session.providerRoute = provider.route
        session.info.mode = mode
        session.info.providerName = provider.name + ' (' + providerNote(provider) + ')'
        check(provider.id === session.info.provider, '当前服务商与所选配置不一致，请检查配置。', 502)
        if (resume) {
          if (saved.pending) {
            const blocks = await supplements(home,saved)
            await rpc.injectHistory(session.threadId,blocks.at(-1).messages)
          }
          restored = 'native'
        } else if (history?.length) {
          await rpc.injectHistory(session.threadId, history)
          restored = 'messages'
        }
      } else if (session.reloadDefaults) {
        // A trusted project may override the profile's new defaults.
        const { providers, defaultProvider } = await providerData(rpc)
        if (providers.find(p => p.id === defaultProvider)?.route !== session.providerRoute) {
          throw new WebError(routeNotice, 409, 'routeChanged')
        }
        const defaults = await rpc.displayConfig(project?.path)
        session.info.model = defaults.model || session.info.model
        session.info.effort = defaults.effort
        session.reloadDefaults = false
      }
      if (!fresh && route !== session.route) throw new WebError(routeNotice, 409, 'routeChanged')
      if (workspace) await this.#workspace(projectId, additional)
      check(!signal.aborted && this.#sessions.get(id) === session, '已停止。')
      const options = { model: model || session.info.model, effort: effort || session.info.effort }
      emit({ type: 'ready', ...session.info, ...options,
        route: session.route, resumed: !!restored, restored })
      const usage = await runTurn(session, body.prompt, options, emit)
      session.lastOptions = options
      session.revision++
      let stored = true
      try { await saveThread(home, id, session, body.prompt) }
      catch {
        stored = false
        emit({type:'warning',message:'对话记录未完整保存，请在刷新前复制重要内容。'})
      }
      if (this.#sessions.get(id) !== session) return
      // The CLI only permits one writer per native thread. Release the
      // writer immediately so the terminal can pick up the next turn.
      if (project) stop()
      else {
        session.last = Date.now()
        session.busy = false
        session.timer = setTimeout(stop, idleMs).unref()
        rpc.onClose = stop
      }
      emit({ type: 'done', usage, revision: session.revision, stored, native:!!session.record?.threadId })
    } catch (error) {
      stop()
      throw error
    } finally {
      signal.removeEventListener('abort', stop)
    }
  }

  async history(action,body,signal) {
    const {profile,id} = body
    if (action !== 'listChats') chatId(id)
    else fields(body,['profile','cursor','query'])
    await this.#verify(profile)
    const home = profileHome(profile,this.#options.env)
    await checkThreadHome(home)
    check(!signal.aborted && !this.#writing.has(profile) && this.#settings.size < 8,'服务忙，请稍后重试。',409)
    const session = this.#sessions.get(id)
    check(!session || session.profile === profile, '对话与配置不匹配。', 409)
    check(!session?.busy && !this.#historyBusy.has(id),'对话正在使用，请稍后重试。',409)
    if (session) this.forget(id)
    const rpc = new CodexRpc(profile,this.#options,null,true)
    this.#settings.add(rpc)
    if (id) this.#historyBusy.add(id)
    const abort = () => rpc.close()
    signal.addEventListener('abort',abort,{once:true})
    try {
      await rpc.initialize()
      return await this.#history.action(action,rpc,home,body,this.#projects)
    } finally {
      signal.removeEventListener('abort',abort)
      this.#settings.delete(rpc)
      this.#historyBusy.delete(id)
      rpc.close()
    }
  }

  forget(id) {
    const session = this.#sessions.get(id)
    if (!session) return
    this.#sessions.delete(id)
    clearTimeout(session.timer)
    session.rpc.close()
  }

  close() {
    this.#stopped = true
    this.#summaries.clear()
    for (const id of this.#sessions.keys()) this.forget(id)
    for (const rpc of this.#settings.values()) rpc.close()
  }
}
