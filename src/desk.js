import { lstat, realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { manageProfile, openInVSCode, providerData, threadInfo } from './profiles.js'
import { workspaceGuidance, toolGuidanceVersion, CodexRpc, listProfiles, cliEnvironment, initProfile } from './rpc.js'
import { canWrite, checkHome, managed, matchesKey, profileHome, profileSnapshot, profileStamp, validateKey } from './credentials.js'
import { confirmedUrl, previewModels, checkImageModel } from './models.js'
import { analyze, iterationSettings, saveIterationSettings } from './iteration.js'
import { saveSummarySettings, summarySettings, summarize } from './summary.js'
import { readPolicy, savePolicy, executionVersion, shouldRotate, contextDue } from './policy.js'
import { interruptTurn, steerTurn, newStats, runTurn, updateHandoffCounts } from './turn.js'
import { bindThread, writeIndex, checkThreadHome, checkThreadPath, readThread, saveThread, saveAnalysis, saveChanges, supplements, readLocal, writeLocal } from './threads.js'
import { settingsFile } from './settings-file.js'
import { FileChanges } from './changes.js'
import { Verification, verificationNote } from './verification.js'
import { conversationRoute, History, readNative, textHistory, priorMessages, completedMessages, restoreAnalysis } from './history.js'
import { Details } from './details.js'
import { proxySelector } from './preview-proxy.js'
import { inspect } from './inspection.js'
import { Projects } from './projects.js'
import { showInFinder } from './finder.js'
import { defaultMode, providerNote, relayHandoff, isElevatedMode, permissionModes } from '../public/rules.js'
import { check, fields, chatId, profileName, settingsChanges, validateChat, validateProjectIds, WebError, publicError } from './validation.js'

const defaultMaxTasks = 10
const idleMs = 20 * 60 * 1000
const routeNotice = '配置、项目、服务商、地址或 API Key 已改变。为保护历史消息，请新建对话。'

export class Desk {
  #options
  #projects
  #sessions = new Map()
  details = new Details()
  #history = new History(this.#sessions)
  #historyBusy = new Set()
  #settings = new Set()
  #writing = new Set()
  #policyWrites = new Map()
  #creating = new Set()
  #summaries = new Map()
  #stopped = false
  #savingIteration = false
  #savingSummary = false
  #savingTasks = false
  #maxTasks = defaultMaxTasks

  constructor(options) {
    this.#options = { ...options, env: cliEnvironment(options.env), cleanups:new Set() }
    this.#projects = new Projects(options)
  }

  projects() { return this.#projects.list() }

  async teamContext(profile,key) {
    chatId(key)
    await this.#verify(profile)
    const home=profileHome(profile,this.#options.env)
    await checkThreadHome(home)
    const {workspaces}=await this.projects()
    const group=workspaces.find(item=>item.key===key)
    check(group && !group.missing,'项目已移除或工作目录已变化，请重新确认。',409)
    const {policy}=await readPolicy(home,profile)
    return {profile,key,home,policy,version:executionVersion(policy),name:group.name,dirs:group.dirs.map(d=>d.id)}
  }

  get maxTasks() { return this.#maxTasks }

  async taskSettings(body) {
    fields(body,['maxTasks','previous'])
    const save=Object.hasOwn(body,'maxTasks')
    check(!this.#savingTasks,'正在保存任务设置。',409)
    this.#savingTasks=true
    try {
      const file=await settingsFile(this.#options.env.HOME,'tasks.json',save)
      const current=(file && (await readLocal(file))?.maxTasks) ?? defaultMaxTasks
      const maxTasks=save ? body.maxTasks : current
      check(Number.isSafeInteger(maxTasks) && maxTasks>0,'同时运行的任务数须为正整数。')
      if (save) {
        check(body.previous===current,'任务设置已更新，请重新打开设置后再保存。',409)
        await writeLocal(file,{maxTasks})
      }
      this.#maxTasks=maxTasks
      this.#trimIdle()
      return {maxTasks}
    } finally { this.#savingTasks=false }
  }

  // Jobs owns admission. A lower limit must not interrupt an admitted
  // goal, even when its next turn needs a fresh CLI process.
  #trimIdle(reserve=0) {
    const excess=this.#sessions.size+reserve-this.#maxTasks
    if (excess<=0) return
    const idle=[...this.#sessions].filter(([,s])=>!s.busy).sort((a,b)=>a[1].last-b[1].last)
    for (const [id] of idle.slice(0,excess)) this.forget(id)
  }

  projectFiles(body, signal) { return this.#projects.files(body,signal) }

  async inspect(body,signal) {
    validateProjectIds(body)
    check(body.projectId)
    const root=await this.#resolveProject(body.projectId)
    const result=await inspect(root.path,body,signal)
    if (['tree','createTree'].includes(body.action)) {
      const {project}=await this.selectProject({path:result.path},signal)
      result.id=project.id
    }
    return result
  }

  async reveal(body) {
    fields(body,['path','projectId','additionalProjectIds'])
    validateProjectIds(body)
    const workspace=await this.#workspace(body.projectId,body.additionalProjectIds)
    const home=await realpath(this.#options.env.HOME || homedir())
    return showInFinder(body.path,{home,paths:workspace?.paths || []},this.#options.openFinder)
  }

  workspace(body,signal) { return this.#projects.workspace(body,signal) }

  selectProject(body, signal) { return this.#projects.select(body, signal) }

  async #resolveProject(id, expectedStamp) {
    try { return await this.#projects.resolve(id, expectedStamp) }
    catch (error) {
      for (const [chatId, session] of this.#sessions) {
        if (session.projectId !== id && !session.additional.includes(id)) continue
        session.stopReason = error
        this.forget(chatId)
      }
      throw error
    }
  }

  async #workspace(primary, additional = [], expectedStamps) {
    if (!primary) return null
    const ids = [primary, ...additional]
    const projects = await Promise.all(ids.map((id,i) => this.#resolveProject(id, expectedStamps?.[i])))
    const refs = projects.map(({id,name})=>({id,name}))
    return { ...refs[0], path:projects[0].path, paths:projects.map(item=>item.path),
      stamps:projects.map(item=>item.stamp), ref:{...refs[0],extra:refs.slice(1)} }
  }

  async decide(body) {
    fields(body, ['id', 'requestId', 'decision'])
    chatId(body.id)
    chatId(body.requestId)
    const session = this.#sessions.get(body.id)
    const approvals = session?.approvals
    check(approvals, '此审批已失效。', 409)
    if (['accept','acceptOutside','acceptSensitive'].includes(body.decision)) {
      await this.#workspace(session.projectId, session.additional, session.project.stamps)
      if (body.decision==='acceptSensitive') {
        const home=profileHome(session.profile,this.#options.env)
        const {policy}=await readPolicy(home,session.profile)
        check(policy.sensitiveFiles==='ask' && !policy.workspaceOnly,'敏感文件审批已关闭。',409)
        check(session.stamp && await profileStamp(home)===session.stamp,'无法确认服务商配置未变化，请拒绝并重新发送。',409)
      }
      check(this.#sessions.get(body.id)?.approvals === approvals && !session.interrupting, '此审批已失效。', 409)
    }
    approvals.decide(body.requestId, body.decision)
    return { ok: true }
  }

  async iteration(body) {
    if (!Object.keys(body).length) return iterationSettings(this.#options.env)
    check(!this.#savingIteration,'正在保存分析设置，请稍后重试。',409)
    this.#savingIteration=true
    try {
      return await saveIterationSettings(this.#options.env,body,profile=>this.#summary(profile,true))
    } finally { this.#savingIteration=false }
  }

  async summary(body) {
    if (!Object.keys(body).length) return summarySettings(this.#options.env)
    check(!this.#savingSummary,'正在保存摘要设置，请稍后重试。',409)
    this.#savingSummary = true
    try {
      return await saveSummarySettings(this.#options.env,body,profile=>this.#summary(profile,true))
    } finally { this.#savingSummary = false }
  }

  async policy(body) {
    fields(body,['profile','policy','version'])
    const {profile,policy,version} = body
    await this.#verify(profile)
    const home = profileHome(profile,this.#options.env)
    if (!policy) return readPolicy(home,profile)
    check(!this.#writing.has(profile) && !this.#policyWrites.has(profile),'正在保存配置。',409)
    const saving=savePolicy(home,profile,policy,version,()=>{
      for (const s of this.#sessions.values()) check(s.profile !== profile || !s.busy,
        '任务运行中只能调整交接提醒和强制交接次数。请还原其他改动后再保存。',409)
      this.#writing.add(profile)
    })
    this.#policyWrites.set(profile,saving)
    try {
      const result = await saving
      if (!result.countsOnly) this.#summaries.delete(profile)
      for (const [id,s] of this.#sessions) {
        if (s.profile !== profile) continue
        if (result.countsOnly) updateHandoffCounts(s,result.policy)
        else this.forget(id)
      }
      return result
    } finally {
      this.#policyWrites.delete(profile)
      this.#writing.delete(profile)
    }
  }

  async follow(id, action, {text, images, requestId, answers}) {
    const session = this.#sessions.get(id)
    check(session?.activeTurn && !session.interrupting,'当前任务已结束或仍在连接。',409)
    if (action === 'answer') return session.approvals.answer(requestId,answers)
    const turn=session.activeTurn
    if (images) {
      await checkImageModel(session.rpc,session.info.provider,session.activeModel)
      check(this.#sessions.get(id)===session && session.activeTurn===turn && !session.interrupting,'当前任务已结束。',409)
    }
    await steerTurn(session,text,images)
    check(this.#sessions.get(id)===session && session.activeTurn===turn,
      '本轮已结束，无法确认补充是否保存，请先核对对话记录。',409)
    if (images) session.hasImages=true
  }

  // Between turns there may be no CLI process. Read the saved transcript
  // without acquiring a writer or blocking an imminent scheduled wake-up.
  async #readWaiting(profile,read) {
    const home=profileHome(profile,this.#options.env)
    await checkThreadHome(home)
    check(!this.#stopped && !this.#writing.has(profile) && this.#settings.size<8,'服务忙，请稍后重试。',409)
    const rpc=new CodexRpc(profile,this.#options,null,true)
    this.#settings.add(rpc)
    try {
      await rpc.initialize()
      return await read(rpc,home)
    } finally {
      this.#settings.delete(rpc)
      rpc.close()
    }
  }

  async prior(id,page,waitingProfile) {
    if (waitingProfile) return this.#readWaiting(waitingProfile,async (rpc,home)=>{
      const record=await readThread(home,id)
      check(record?.turnId,'找不到上轮记录。',409)
      return priorMessages(rpc,home,record,{
        omitTurn:record.turnId,page,recent:page?.recent,projects:this.#projects,capture:this.details.capture(waitingProfile,id)
      })
    })
    const session = this.#sessions.get(id)
    if (!session?.busy || (!session.activeTurn && !session.analyzing) || !session.record) return []
    const home = profileHome(session.profile,this.#options.env)
    return priorMessages(session.rpc,home,session.record,{
      omitTurn:session.reanalyzing ? undefined : session.activeTurn || session.turnId,page,recent:page?.recent,projects:this.#projects,capture:this.details.capture(session.profile,id)
    })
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
    const {policy} = await readPolicy(profileHome(profile,this.#options.env),profile)
    check(!signal?.aborted, '已取消。')
    check(!this.#writing.has(profile), '正在更新此配置，请稍后再试。', 409)
    check(this.#settings.size < 8, '操作过于频繁，请稍后再试。', 429)
    const writing = action === 'save' || action === 'endpoint'
    if (writing) {
      check(!this.#policyWrites.has(profile),'正在保存策略，请稍后再试。',409)
      for (const item of this.#sessions.values()) {
        check(item.profile !== profile || !item.busy, '此配置正在回答问题，请完成或停止后再保存。', 409)
      }
    }
    const rpc = new CodexRpc(profile, this.#options,null,false,policy)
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
      const result = await manageProfile(action, body, rpc, this.#options.env, signal, project,policy)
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

  async #review(session,home,goal,signal,emit,progress) {
    const {record,stats,turnId,projectId,additional,project}=session
    const {id}=record
    // The main answer is already durable. A queued correction takes priority
    // over starting another review or following its recommendation.
    if (progress().queued) stats.goal=goal.status('continue')
    else {
      emit({type:'activity',phase:'analysis',status:goal.repeatedChecks?'多轮验证结果相同，正在分析其他改进方向…':'正在准备独立分析…'})
      session.analyzing=true
      let result
      try {
        result=await analyze({options:this.#options,settings:goal.settings,main:session,goal,signal,emit,
          queued:()=>progress().queued,
          verifyWorkspace:()=>this.#workspace(projectId,additional,project.stamps),
          available:name=>!this.#stopped && !this.#writing.has(name) && this.#sessions.get(id)===session})
      } finally { session.analyzing=false }
      if (signal.aborted) {
        session.interrupted=true
        stats.goal=goal.status('stopped')
        if (session.reanalyzing) return
      } else if (!result || (progress().queued && result.state!=='error')) stats.goal=goal.status('continue')
      else stats.goal=goal.analyzed(result)
    }
    if (stats.goal.analysis || session.reanalyzing) {
      const pending=stats.goal.state==='error' ? goal.analysisContext(session.goalAnswer.state) : undefined
      await saveAnalysis(home,id,turnId,stats.goal.analysis,pending)
      record.hasAnalysis=true
    }
    record.stats={...stats,goal:{...stats.goal,analysis:undefined}}
    record.goalTurns[turnId].state=stats.goal.state
    await writeIndex(home,record)
  }

  async ask(body, signal, emit, onPolicy = ()=>{}, goal = null, team = null, steers = [], progress = ()=>({})) {
    validateChat(body,256000)
    const { profile, id, model, effort, revision, route, projectId, additionalProjectIds: additional = [] } = body
    check(!this.#historyBusy.has(id),'该对话正在使用，请稍后重试。',409)
    await this.#verify(profile)
    const home = profileHome(profile, this.#options.env)
    const mode = body.mode ?? defaultMode(projectId)
    const retry=body.retryAnalysis
    const confirmedRoute = body.fullRoute ?? body.enhancedRoute
    const workspace = await this.#workspace(projectId, additional)
    // Each permission change launches a new sandbox and rechecks the roots.
    const project = mode === 'chat' ? null : {
      ...workspace, mode, tempGuidance:toolGuidanceVersion, path: workspace?.path ?? await realpath(this.#options.cwd),
      paths: workspace?.paths ?? [], home: await realpath(this.#options.env.HOME || homedir())
    }
    // A manual edit must take effect even when the old CLI thread is still live.
    await checkThreadHome(home)
    const stamp = await profileStamp(home)
    const saved = await readThread(home,id)
    check(!saved?.archived,'会话已归档，请先恢复。',409,'historyMissing')
    if (goal?.persistent && !goal.settings) goal.settings=await iterationSettings(this.#options.env)
    // An automatic continuation racing a save must use the committed policy,
    // not fail the job or start with thresholds read before the rename.
    let {policy} = await readPolicy(home,profile)
    const saving=this.#policyWrites.get(profile)
    if (saving) {
      const written=await saving.catch(()=>null)
      if (written) policy={...written.policy}
    }
    const version=executionVersion(policy)
    if (retry) {
      check(!team && saved?.threadId && (saved.additional || []).join()===additional.join(),
        '请在原对话和原工作目录中重新分析。',409)
      check(goal?.settings?.version===retry,'分析设置已变化，请重新确认。',409)
    }
    if (team) check(team.version===version && stamp===team.stamp,'配置已变化，请核对后重新分派。',409)
    const guarded=!!team && (team.guard || policy.teamGuard)
    const coordinator=team?.coordinator
    const policyVersion=(coordinator?'lead:':team?.worker?'worker:':guarded?'guard:':'')+version
    if (guarded || coordinator || team?.worker) policy.allowAgents=false
    validateChat(body,policy.promptLimit)
    onPolicy(policy)
    if (project) {
      project.nativeApproval = !isElevatedMode(mode) && !!project.paths.length && !policy.workspaceOnly
      project.sensitiveFiles = mode==='enhanced' ? policy.sensitiveFiles : 'deny'
    }
    check(!policy.workspaceOnly || ['workspace','chat'].includes(mode),'此配置只允许工作区模式或仅聊天。',409)
    if (saved?.project !== undefined) check(saved.project?.id === projectId,routeNotice,409,'routeChanged')
    check(!signal.aborted, '已停止。')
    check(!this.#writing.has(profile), '正在更新配置，请稍后重试。', 409)
    const callsKey = project ? 'nativeCalls' : 'textCalls'
    const rotate = !!saved && (body.handoff || (saved.threadId && (coordinator && saved.teamTools!==2 || team?.worker && !saved.workerTools)) || shouldRotate(policy, saved.stats?.[callsKey] ?? 0)
      || !!(project && policy.auto && relayHandoff(saved.stats)) || contextDue(policy,saved.stats))
    if (project) {
      project.teamTools=!!coordinator
      project.workerTools=!!team?.worker
      project.sensitiveTool = saved?.threadId && !rotate ? !!saved.sensitiveTool :
        project.paths.length>0 && project.sensitiveFiles==='ask'
      project.browserTool = policy.browserCheck && (!saved?.threadId || rotate || !!saved.browserTool)
      project.browserDisableAudioOutput = policy.browserDisableAudioOutput
      project.webPort = this.#options.webPort?.()
      if (project.browserTool) project.proxyFor=proxySelector(policy,this.#options.env)
    }
    let session = this.#sessions.get(id)
    check(!session?.busy && !this.#historyBusy.has(id), '该对话正在使用，请稍后重试。', 409)
    check(!session || session.projectId === projectId, '请新建对话以切换项目。', 409)
    check(!session || session.profile === profile, '请新建对话以切换配置。', 409)
    if (session && (retry || rotate || session.policyVersion !== policyVersion || session.stamp !== stamp || session.mode !== mode || session.confirmedRoute !== confirmedRoute
      || session.revision !== revision || session.additional.join() !== additional.join()
      || session.project?.stamps?.join() !== project?.stamps?.join())) {
      this.forget(id)
      session = null
    }
    const fresh = !session
    if (fresh) {
      this.#trimIdle(1)
      session = { rpc: new CodexRpc(profile, this.#options, retry ? null : project, true,policy), policyVersion,projectId, additional, project, profile,
        stamp, revision, mode, projectRef:workspace?.ref ?? null, confirmedRoute }
      this.#sessions.set(id, session)
    }
    clearTimeout(session.timer)
    session.policy = policy
    session.busy = true
    session.teamGuard=guarded
    session.coordinator=coordinator
    session.worker=team?.worker
    session.leadTeam=coordinator ? team.key : undefined
    session.interrupted = session.interrupting = session.forced = false
    session.continueTask = session.preparing = session.prepared = false
    session.capture = this.details.capture(profile,id)
    session.answer = null
    session.hasImages = !!body.images
    session.turnId = session.turnError = null
    session.rotated = !!rotate
    session.handoffNote = null
    session.shortContext = rotate || saved?.shortText
    const stats = session.stats = newStats(saved?.stats,policy,rotate)
    if (project && !rotate) {
      stats.toolCalls=saved?.stats?.toolCalls ?? 0
      stats.responses=saved?.stats?.responses ?? 0
    }
    session.goalAnswer=null
    session.goalStep=goal?.step
    if (goal) stats.goal=goal.status()
    stats.nativeCalls = saved?.stats?.nativeCalls ?? 0
    if (!project) Object.assign(stats,relayHandoff(saved?.stats))
    stats.textCalls = saved?.stats?.textCalls ?? 0
    stats.calls = rotate ? 0 : stats[callsKey]
    session.cliTotal = !fresh ? session.cliTotal : project && !rotate ? saved?.stats?.nativeTotal : null
    stats.nativeTotal = rotate && project ? null : saved?.stats?.nativeTotal
    let checkpoint
    const stop = () => { if (this.#sessions.get(id) === session) this.forget(id) }
    const interrupt = () => interruptTurn(session)
    signal.addEventListener('abort', interrupt, { once: true })
    const { rpc } = session
    try {
      let restored, newNative, changes, verification, history
      emit({ type: 'status', fresh })
      if (fresh) {
        await rpc.initialize()
        const { providers, defaultProvider } = await providerData(rpc)
        const provider = providers.find(item => item.id === defaultProvider)
        check(provider, '当前配置没有可用的默认服务商。', 502)
        if (isElevatedMode(mode) && confirmedRoute !== provider.route) {
          throw new WebError(permissionModes[mode]+'的服务商或凭证已变化，请刷新配置后重试。', 409, 'routeChanged')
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
        const resume = project && saved?.threadId && !rotate
        let previousName
        if (saved) check(saved.revision === revision,'会话已有更新，请从侧栏重新打开后继续。',409,'historyChanged')
        if (retry) {
          // Check the original writer without opening, rotating, injecting into
          // or submitting a turn on the primary CLI thread.
          await readNative(rpc,home,saved.threadId,defaultProvider)
          check(await rpc.atCheckpoint(saved.threadId,saved.turnId),
            '原生会话已有更新，请重新打开。',409,'historyChanged')
          const reason=await restoreAnalysis(rpc,home,saved,goal)
          const defaults=await rpc.displayConfig(project.path)
          check(!signal.aborted && this.#sessions.get(id)===session,'已停止。')
          const options={model:model || defaults.model,effort:effort || defaults.effort}
          Object.assign(session,{threadId:saved.threadId,turnId:saved.turnId,providerRoute:provider.route,
            activeModel:options.model,lastOptions:options,goalAnswer:{state:reason},stats:{...saved.stats,goal:goal.status('analyze')}})
          emit({type:'ready',native:true,route:session.route,project:session.projectRef,stats:{...session.stats},
            sensitiveTool:!!saved.sensitiveTool,...options})
          session.reanalyzing=session.analyzing=true
          emit({type:'started'})
          await this.#review(session,home,goal,signal,emit,progress)
          emit({type:'done',stats:session.stats,usage:saved.stats.turnTokens,revision,stored:true,native:true,interrupted:session.interrupted})
          return
        }
        if (resume) {
          await readNative(rpc,home,saved.threadId,defaultProvider)
          check(await rpc.atCheckpoint(saved.threadId,saved.turnId),
            '原生会话已有更新，请从侧栏重新打开后继续。',409,'historyChanged')
        } else if (saved) {
          if (rotate || saved.shortText || saved.previous?.length) {
            if (saved.threadId) {
              const prior = await readNative(rpc,home,saved.threadId,defaultProvider)
              previousName = prior.name || (goal ? prior.preview?.trim().slice(0,80) : undefined)
            }
            const messages = await priorMessages(rpc,home,saved,{forSummary:true})
            const result = await summarize({options:this.#options,home,record:saved,messages,rotate:rotate && !guarded,signal,emit,
              available:name=>!this.#stopped && !this.#writing.has(name) && this.#sessions.get(id)===session})
            check(!signal.aborted && this.#sessions.get(id)===session,'已停止。')
            if (rotate) session.handoffNote = {label:result.label,fallback:!!result.fallback,text:result.text}
            history = [{role:'user',text:result.text}]
          } else history = await textHistory(rpc,home,saved)
        }
        // Keep the CLI's resolved defaults separate from per-chat overrides,
        // even if the first message already requests a temporary model.
        const thread = await rpc.thread(defaultProvider, resume ? saved.threadId : undefined)
        if (project) await checkThreadPath(home, thread.thread)
        session.threadId = thread.thread.id
        session.info = threadInfo(thread)
        session.providerRoute = provider.route
        session.info.mode = mode
        session.info.providerName = provider.name + ' (' + providerNote(provider) + ')'
        if (project) project.providerName=session.info.providerName
        check(provider.id === session.info.provider, '当前服务商与所选配置不一致，请检查配置。', 502)
        // Keep the CLI's own developer instructions. Apply web constraints as
        // visible, profile-scoped guidance before the user's first request.
        const changedScope = !resume || saved.tempGuidance!==toolGuidanceVersion || saved.mode !== mode || saved.additional?.join() !== additional.join()
          || saved.browserEnabled !== project?.browserTool || saved.browserOrigin !== undefined
          || saved.sensitiveFiles !== project?.sensitiveFiles
          || !!saved.coordinating!==!!coordinator || saved.agents !== policy.allowAgents || saved.nativeApproval !== project?.nativeApproval
        const instructions = []
        if (!resume && policy.initial.trim()) instructions.push(policy.initial.trim())
        if (project && changedScope) instructions.push(workspaceGuidance(project,policy.allowAgents))
        if (project && (policy.avoidIdle ? !resume || !saved.avoidIdle : resume && saved.avoidIdle)) instructions.push(policy.avoidIdle
          ? '不要长时间休眠、轮询或空转。先推进独立的有效工作，确需等待时按本轮目标约定或用户指示处理。'
          : '按本次目标和用户指示处理等待。')
        if (project?.sensitiveFiles==='ask' && !project.sensitiveTool && project.paths.length) {
          emit({type:'warning',message:'当前线程未注册敏感文件审批工具。交接到新线程后可用，当前仍直接拒绝。'})
        }
        if (instructions.length) await rpc.injectHistory(session.threadId,[{role:'user',text:instructions.join('\n')}])
        if (resume) {
          if (saved.pending) {
            const blocks = await supplements(home,saved)
            await rpc.injectHistory(session.threadId,completedMessages(blocks.at(-1).messages))
          }
          restored = 'native'
        }
        newNative = project && !resume
        if (newNative && previousName) session.record = {...saved,name:previousName}
        if (newNative && !saved && team) session.record={name:team.name}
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
      const options = { model: model || session.info.model, effort: effort || session.info.effort }
      session.activeModel = options.model
      if (body.images) await checkImageModel(rpc,session.info.provider,options.model)
      if (workspace) await this.#workspace(projectId, additional, workspace.stamps)
      check(!signal.aborted && this.#sessions.get(id) === session, '已停止。')
      // Check the directory only after the route has been confirmed and the
      // potentially slow summary has finished. Reuse the pre-turn scan.
      let previousChecks
      if (project) {
        session.files=new FileChanges(session.project,event=>{ changes=event.changes; emit(event) })
        session.verification=new Verification(session.project)
        await session.files.start()
        check(!signal.aborted && this.#sessions.get(id)===session,'已停止。')
        if (Array.isArray(saved?.verification)) {
          const rows=rotate ? saved.verification : saved.verification.filter(r=>r?.revision===revision)
          previousChecks=verificationNote(rows,session.files.initialVersion)
        }
      }
      if (history?.length) {
        if (previousChecks && session.handoffNote) {
          session.handoffNote.text+='\n\n'+previousChecks
          history[0].text=session.handoffNote.text
        }
        await rpc.injectHistory(session.threadId,history)
        restored='messages'
      }
      if (newNative) await bindThread(home,id,session)
      if (goal) {
        const guidance=[goal.instructions(rotate),!rotate && previousChecks,coordinator?.instructions(),team?.worker?.owner.workerGuidance(team.worker)].filter(Boolean).join('\n')
        await rpc.injectHistory(session.threadId,[{role:'user',text:guidance}])
        check(!signal.aborted,'已停止。')
      }
      emit({ type: 'ready', ...session.info, ...options,native:!!session.record?.threadId,sensitiveTool:!!session.record?.sensitiveTool,
        route: session.route, resumed: !!restored, restored, rotated:!!rotate, handoffNote:session.handoffNote, stats:{...stats},project:session.projectRef })
      let usage, turn, failure
      try {
        usage = await runTurn(session, body.prompt, {...options,images:body.images}, emit, () => {
          turn=session.activeTurn
          if (project) checkpoint = bindThread(home,id,session).catch(()=>false)
        },signal)
      } catch (error) {
        // Only the web transcript can retain accepted inputs in a temporary
        // thread. Keep the failure terminal so no queued task starts.
        if (project || !steers.length || !session.answer) throw error
        if (signal.aborted) session.interrupted = session.answer.stopped = true
        else {
          failure=error
          session.answer.error=publicError(error)
        }
      } finally {
        try {
          if (turn && session.files) {
            await session.files.finish()
            if (changes) await saveChanges(home,id,turn,changes)
          }
        } catch { emit({type:'warning',message:'本轮文件变更记录未完整保存。'}) }
        await checkpoint
        if (turn && session.record && session.verification) {
          const {initialVersion,finalVersion,lastWrite}=session.files
          const changed=initialVersion!==finalVersion || !!(changes?.files.length || changes?.hidden || changes?.partial)
          verification=session.verification.finish(session.record,finalVersion,changed,lastWrite)
        }
        session.files=session.verification=null
      }
      if (coordinator?.unread.length && session.goalAnswer && session.goalAnswer.state!=='blocked') {
        // Give the lead one bounded review when it ends without collecting work.
        session.goalAnswer.state=coordinator.unread.some(e=>!e.reminded)?'continue':'blocked'
      }
      if (goal) stats.goal=goal.finish(session.goalAnswer,session.interrupted || signal.aborted,session.forced,verification?.signature)
      session.lastOptions = options
      stats[callsKey] = stats.calls
      if (project) stats.nativeTotal = session.cliTotal
      // A stopped temporary thread has no CLI history. Keep acknowledged
      // additions visible, without replaying that unfinished turn later.
      const persist = project || !session.interrupted || steers.length>0
      if (persist) session.revision++
      let stored = false
      try {
        if (persist) {
          await saveThread(home,id,session,body.prompt,body.images,steers)
          stored = true
        } else stored = !!saved
      } catch {
        if (goal) stats.goal=goal.status('error')
        emit({type:'warning',message:'对话记录未完整保存，请在刷新前复制重要内容。'})
      }
      if (stored && goal?.persistent) goal.record(progress(),verification?.note)
      if (stored && stats.goal?.state==='analyze') {
        await this.#review(session,home,goal,signal,emit,progress)
      }
      if (this.#sessions.get(id) !== session) return
      // Release the native writer by default. A profile can opt into a short lease.
      if (failure || session.interrupted || session.forced || !stored || ['wait','input'].includes(stats.goal?.state) || (project && !policy.keepAlive)) stop()
      else {
        session.last = Date.now()
        session.busy = false
        session.timer = setTimeout(stop, project ? policy.keepAlive*1000 : idleMs).unref()
        rpc.onClose = stop
        this.#trimIdle()
      }
      const result={usage,stats,revision:session.revision,stored,native:!!session.record?.threadId}
      if (failure) emit({type:'error',...result,message:session.answer.error,code:failure instanceof WebError ? failure.code : undefined})
      else emit({type:'done',...result,continueTask:session.continueTask,interrupted:session.interrupted})
    } catch (error) {
      await checkpoint
      if (project && checkpoint && session.record?.threadId === session.threadId) {
        if (goal) stats.goal=goal.status(signal.aborted?'stopped':'error')
        stats.nativeCalls = stats.calls
        stats.nativeTotal = session.cliTotal
        await writeIndex(home,{...session.record,stats}).catch(()=>{
          emit({type:'warning',message:'中断记录未能更新，请重新打开会话核对进度。'})
        })
      }
      stop()
      if (signal.aborted) throw new WebError('已停止。',409,'interrupted')
      throw error
    } finally {
      if (retry) stop()
      session.coordinator=session.worker=null
      signal.removeEventListener('abort', interrupt)
    }
  }

  async history(action,body,signal,active,waiting=false) {
    const {profile} = body
    const batch = action === 'batchChats'
    if (batch) {
      fields(body,['profile','action','archived','items'])
      check(typeof body.archived === 'boolean' && [body.archived ? 'restoreChat' : 'archiveChat','deleteChat'].includes(body.action))
      check(Array.isArray(body.items) && body.items.length > 0 && body.items.length <= 60)
      const ids = new Set()
      for (const item of body.items) {
        fields(item,['id','native'])
        chatId(item.id)
        check(!ids.has(item.id) && typeof item.native === 'boolean')
        ids.add(item.id)
      }
    } else if (action !== 'listChats') chatId(body.id)
    else fields(body,['profile','cursor','query','archived','pinned'])
    // This read-only projection can share the live RPC, just like watch().
    // Never resume, close, or update the index of a running conversation.
    if (action==='earlier') {
      if (waiting) return this.#readWaiting(profile,(rpc,home)=>
        this.#history.action(action,rpc,home,body,this.#projects,this.details.capture(profile,body.id)))
      const session=this.#sessions.get(body.id)
      if (session?.busy) {
        check(session.profile===profile && (session.activeTurn || session.analyzing) && session.record,'正在切换任务，请稍后再试。',409)
        const home=profileHome(profile,this.#options.env)
        await checkThreadHome(home)
        return this.#history.action(action,session.rpc,home,body,this.#projects,this.details.capture(profile,body.id))
      }
    }
    // Preserve the state at submission, even if a job ends during CLI startup.
    const busyMessage='对话正在使用，请稍后重试。'
    const busy=id=>active(id) || this.#sessions.get(id)?.busy || this.#historyBusy.has(id)
    const occupied=new Set(batch ? body.items.filter(item=>busy(item.id)).map(item=>item.id) : [])
    if (!batch && body.id) check(!busy(body.id),busyMessage,409)
    await this.#verify(profile)
    if (batch && occupied.size===body.items.length) {
      return {results:body.items.map(({id})=>({id,error:busyMessage}))}
    }
    const home = profileHome(profile,this.#options.env)
    await checkThreadHome(home)
    check(!signal.aborted && !this.#writing.has(profile) && this.#settings.size < 8,'服务忙，请稍后重试。',409)
    const rpc = new CodexRpc(profile,this.#options,null,true)
    this.#settings.add(rpc)
    const perform = async (method,params) => {
      const {id} = params
      const session = this.#sessions.get(id)
      check(!session || session.profile === profile, '对话与配置不匹配。', 409)
      check(!occupied.has(id) && !busy(id),busyMessage,409)
      if (session && method !== 'previewChat' && method !== 'earlier') this.forget(id)
      if (id) this.#historyBusy.add(id)
      try {
        const result = await this.#history.action(method,rpc,home,params,this.#projects,this.details.capture(profile,id))
        if (method==='archiveChat' || method==='deleteChat') this.details.forget(profile,id)
        if (method==='listChats') for (const item of result.items) if (active(item.id)) item.busy=true
        return result
      } finally { this.#historyBusy.delete(id) }
    }
    const abort = () => rpc.close()
    // Once a mutation starts, finish its entire handoff chain even if the tab closes.
    if (!batch && !['archiveChat','restoreChat','deleteChat'].includes(action)) signal.addEventListener('abort',abort,{once:true})
    try {
      await rpc.initialize()
      check(!signal.aborted,'请求已取消。',409)
      if (!batch) return await perform(action,body)
      const results=[]
      for (const item of body.items) {
        if (signal.aborted) break
        const params={profile,...item}
        if (body.action==='deleteChat') params.archived=body.archived
        try {
          await perform(body.action,params)
          results.push({id:item.id})
        } catch (error) { results.push({id:item.id,error:publicError(error)}) }
      }
      return {results}
    } finally {
      signal.removeEventListener('abort',abort)
      this.#settings.delete(rpc)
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

  async waitForCleanup() {
    await Promise.all(this.#options.cleanups)
  }
}
