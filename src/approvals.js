import { randomUUID } from 'node:crypto'
import { lstatSync, realpathSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import { projectPath, grantablePath } from './projects.js'
import { check } from './validation.js'
import { redact } from './policy.js'
import { fileTool, fileRequest } from './sensitive.js'

// Never send raw RPC, command output,
// credential prompts or editable approval parameters to the browser.
function readable(text) {
  return typeof text === 'string' && text.length <= 64000
    && !/[\x00-\x08\x0b-\x1f\x7f\u202a-\u202e\u2066-\u2069]/.test(text)
}

const permissionsMethod = 'item/permissions/requestApproval'

function identify(path) {
  try {
    if (realpathSync.native(path) !== path) return null
    const stat = lstatSync(path,{bigint:true})
    if (!stat.isDirectory() && !(stat.isFile() && stat.nlink === 1n)) return null
    return [stat.dev,stat.ino].join(':')
  } catch { return null }
}

// Accept only exact, local paths. Some CLI versions send both the deprecated
// read/write lists and entries. Never approve a second, undisplayed scope.
function requestedPaths(profile, project) {
  const fs = profile?.fileSystem
  if (!fs || profile.network != null || Object.keys(profile).some(k => !['network','fileSystem'].includes(k))
    || Object.keys(fs).some(k => !['read','write','entries'].includes(k))) return null
  const grants = {read:[],write:[]}
  const paths = []
  const entries = fs.entries
  if (entries !== undefined && !Array.isArray(entries)) return null
  for (const access of ['read','write']) {
    const list = fs[access] ?? []
    if (!Array.isArray(list) || list.length > 16) return null
    grants[access].push(...list)
  }
  const hasLists = grants.read.length || grants.write.length
  for (const entry of entries || []) {
    if (!entry || !['read','write'].includes(entry.access) || entry.path?.type !== 'path') return null
    if (!hasLists) grants[entry.access].push(entry.path.path)
    else if (!grants[entry.access].includes(entry.path.path)) return null
  }
  for (const [access,list] of Object.entries(grants)) {
    for (const path of list) {
      if (paths.length >= 16 || !grantablePath(path,project)) return null
      if (entries && !entries.some(e => e.access === access && e.path.path === path)) return null
      const identity = identify(path)
      if (!identity) return null
      paths.push({path,access,identity})
    }
  }
  if (!paths.length) return null
  return {
    grants,
    valid: () => paths.every(p => p.identity === identify(p.path)),
    text: paths.map(p => (p.access === 'read' ? '只读' : '读写') + '  ' + p.path).join('\n')
  }
}

function preview(method, params, changes, root, project) {
  const reason = params.reason || ''
  if (!readable(reason) || reason.length > 2000 || typeof params.itemId !== 'string' || !params.itemId) return null
  if (method === permissionsMethod || method === 'item/commandExecution/requestApproval') {
    const turn = method === permissionsMethod
    if (typeof params.cwd !== 'string' || !isAbsolute(params.cwd)
      || (params.cwd !== project.path && !projectPath(root, params.cwd))
      || (params.environmentId != null && params.environmentId !== 'local')
      || (turn && !['ask','enhanced'].includes(project.mode))) return null
    const scope = requestedPaths(turn ? params.permissions : params.additionalPermissions, project)
    if (turn) return scope ? { kind:'permissions', detail:scope.text, reason, scope } : null
    if (!readable(params.command) || !params.command.trim()
      || (params.kind && params.kind !== 'command')
      || params.networkApprovalContext
      || (params.availableDecisions && (!Array.isArray(params.availableDecisions)
        || !params.availableDecisions.includes('accept')))) return null
    if (!scope) {
      // Never reinterpret a malformed scoped request as a broader grant.
      // Terminal-style escalation needs a distinct, explicit user decision.
      if (!project.nativeApproval || params.additionalPermissions != null || params.kind !== 'command'
        || params.environmentId !== 'local' || !params.availableDecisions?.includes('accept')
        || params.proposedNetworkPolicyAmendments?.length || redact(params.command) !== params.command
        || redact(reason) !== reason) return null
      return {kind:'outside',detail:params.command,cwd:params.cwd,reason}
    }
    return { kind: 'command', detail: scope.text + '\n\n' + params.command, cwd: params.cwd, reason, scope }
  }
  if (method === 'item/fileChange/requestApproval' && !params.grantRoot && Array.isArray(changes) && changes.length) {
    let detail = ''
    for (const change of changes) {
      const path = projectPath(root, change?.path)
      const kind = change?.kind?.type
      const move = change?.kind?.move_path ?? change?.kind?.movePath
      const to = move == null ? '' : projectPath(root, move)
      if (!path || path === '.' || to === null || to === '.' || !readable(change.diff)
        || !['add', 'update', 'delete'].includes(kind)) return null
      detail += (detail ? '\n\n' : '') + kind + ' ' + path + (to ? ' → ' + to : '') + '\n' + change.diff
      if (detail.length > 64000) return null
    }
    return { kind: 'patch', detail, reason }
  }
  return null
}

export class Approvals {
  #pending = new Map()
  #changes = new Map()
  #emit
  #root
  #project

  constructor(emit, root, project = {paths:root,mode:'workspace'}) {
    this.#emit = emit
    this.#root = root
    this.#project = project
  }

  get waiting() { return this.#pending.size>0 }

  observe(method, event) {
    if (method === 'serverRequest/resolved') {
      for (const [id, request] of this.#pending) {
        if (request.rpcId === event.requestId) this.#remove(id)
      }
    }
    if (method === 'item/fileChange/patchUpdated' || method === 'item/completed') {
      const itemId = event.itemId ?? event.item?.id
      for (const [id, pending] of this.#pending) {
        if (pending.itemId === itemId) pending.questions ? this.answer(id,[]) : this.decide(id, 'decline')
      }
      if (method === 'item/fileChange/patchUpdated') this.#changes.set(itemId, event.changes)
    }
    if (event.item?.type !== 'fileChange') return
    if (method === 'item/started') this.#changes.set(event.item.id, event.item.changes)
    if (method === 'item/completed') this.#changes.delete(event.item.id)
  }

  answer(requestId, values) {
    const pending = this.#pending.get(requestId)
    check(pending?.questions, '问题已失效。',409)
    check(Array.isArray(values) && (!values.length || values.length === pending.questions.length)
      && values.every(v=>readable(v) && v.trim() && v.length <= 4000),'请填写所有问题。')
    this.#remove(requestId)
    pending.respond(values)
  }

  request({ id: rpcId, method, params }, reply) {
    if (method==='item/tool/call' && params?.tool===fileTool.name && !params.namespace) {
      const request=fileRequest(params.arguments,this.#project)
      const respond=decision=>{
        let result
        if (decision==='accept') {
          try { result=request.apply() } catch { /* Do not expose filesystem errors or values. */ }
        }
        reply({success:result!==undefined,contentItems:[{type:'inputText',text:result ??
          (decision==='accept'?'文件已变化或操作不安全，未授权。':'已拒绝。请跳过此步，不得尝试绕过限制。')}]})
      }
      if (!request || this.#pending.size>=8) {
        respond('decline')
        return true
      }
      const requestId=randomUUID()
      const {path,reason,operation,change}=request
      this.#pending.set(requestId,{rpcId,itemId:params.callId,sensitive:true,respond})
      this.#emit({type:'approval',kind:'sensitive',requestId,detail:path,reason,operation,change,provider:this.#project.providerName})
      return true
    }
    if (method === 'item/tool/requestUserInput') {
      const questions = params?.questions
      if (!Array.isArray(questions) || !questions.length || questions.length > 5 || this.#pending.size >= 8 ||
        questions.some(q=>!q || q.isSecret || !readable(q.id) || !readable(q.question) || q.question.length > 4000
          || (q.options != null && (!Array.isArray(q.options) || q.options.length > 20
            || q.options.some(o=>!readable(o?.label) || o.label.length > 500 || !readable(o.description || '')))))) {
        reply({answers:{}})
        return true
      }
      const requestId = randomUUID()
      const respond = values => reply({answers:Object.fromEntries(
        values.map((v,i)=>[questions[i].id,{answers:[v]}]))})
      this.#pending.set(requestId,{rpcId,questions,respond,itemId:params.itemId})
      this.#emit({type:'approval',kind:'question',requestId,questions:questions.map(q=>({
        question:q.question,options:q.options?.map(o=>({label:o.label,description:o.description?.slice(0,1000)}))
      }))})
      return true
    }
    if (!['item/commandExecution/requestApproval', 'item/fileChange/requestApproval', permissionsMethod].includes(method)) return false
    if (this.#project.mode==='enhanced') {
      // An unscoped retry would bypass the file denies. Only the separate,
      // single-file tool can ask for a sensitive-file decision.
      reply(method===permissionsMethod ? {permissions:{},scope:'turn'} : {decision:'decline'})
      return true
    }
    const data = params && preview(method, params, this.#changes.get(params.itemId), this.#root, this.#project)
    const respond = decision => {
      if (method !== permissionsMethod) return reply({decision})
      const permissions = decision === 'accept' ? {fileSystem:data.scope.grants} : {}
      reply({permissions,scope:'turn'})
    }
    // A partial preview could hide part of a command. Decline unsupported prompts.
    if (!data || data.detail.length > 64000 || this.#pending.size >= 8) {
      respond('decline')
      this.#emit({ type: 'activity', status: '已拒绝未限定路径或超出当前模式的权限请求' })
      return true
    }
    const requestId = randomUUID()
    const { scope, ...display } = data
    this.#pending.set(requestId, { rpcId, respond, outside:data.kind==='outside', valid:scope?.valid, itemId: params.itemId })
    this.#emit({ type: 'approval', requestId, ...display })
    return true
  }

  #remove(requestId) {
    this.#pending.delete(requestId)
    this.#emit({ type: 'resolved', requestId })
  }

  decide(requestId, decision) {
    const pending = this.#pending.get(requestId)
    check(pending && !pending.questions, '此审批已处理或失效。', 409)
    const allow=pending.sensitive?'acceptSensitive':pending.outside?'acceptOutside':'accept'
    check(decision === 'decline' || decision === allow, '审批选项无效。')
    if (decision===allow) decision='accept'
    this.#remove(requestId)
    if (decision === 'accept' && pending.valid && !pending.valid()) {
      pending.respond('decline')
      this.#emit({type:'activity',status:'申请的路径已变化，已拒绝授权'})
      return
    }
    pending.respond(decision)
  }
}
