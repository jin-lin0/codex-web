import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, mkdir, open, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join, resolve, sep } from 'node:path'
import { chatId, check, validateImages } from './validation.js'
import { splitReply } from '../public/rules.js'

// Keep the Web chat -> CLI thread mapping beside the owning profile. The
// browser can only address a Web chat, never supply a CLI ID or rollout path.
async function fileFor(home, id, create = false, folder = 'web-threads') {
  chatId(id)
  const dir = join(home, folder)
  if (create) await mkdir(dir, {recursive:true, mode:0o700})
  const stat = await lstat(dir).catch(missing)
  if (!stat) return null
  check(stat.isDirectory(), '对话索引目录不可用或为共享链接。', 409)
  return join(dir, id + '.json')
}

function missing(error) {
  if (error.code !== 'ENOENT') throw error
  return null
}

export async function checkThreadHome(home) {
  for (const name of await readdir(home)) {
    if (['sessions', 'archived_sessions', 'web-threads', 'web-messages', 'web-summaries','web-changes','web-analyses','web-teams'].includes(name)) {
      const dir = await lstat(join(home, name)).catch(missing)
      check(!dir || dir.isDirectory(), '会话目录为共享链接或不可用，请检查配置。', 409)
    } else if (/^state(_\d+)?\.sqlite(-wal|-shm|-journal)?$/.test(name)) {
      const db = await lstat(join(home, name)).catch(missing)
      check(!db || (db.isFile() && db.nlink === 1), '会话数据库为共享链接或不可用，请检查配置。', 409)
    }
  }
}

export async function checkThreadPath(home, thread, archived = false) {
  const root = join(await realpath(home), archived ? 'archived_sessions' : 'sessions')
  const path = thread.path
  check(typeof path === 'string' && resolve(path) === path && path.startsWith(root + sep),
    '原生会话不在当前配置目录中。', 409)
  // New threads may create the rollout lazily on their first turn.
  for (let dir = dirname(path); dir.startsWith(root + sep); dir = dirname(dir)) {
    const parent = await lstat(dir).catch(missing)
    check(!parent || parent.isDirectory(), '原生会话目录为共享链接或不可用。', 409)
  }
  const stat = await lstat(path).catch(missing)
  if (stat) check(stat.isFile() && stat.nlink === 1 && await realpath(path) === path,
    '原生会话文件为共享链接或不可用。', 409)
}

async function readJson(home, id, folder) {
  const path = await fileFor(home, id, false, folder)
  if (!path) return null
  return readLocal(path, !!folder)
}

export async function readLocal(path, large = false) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(missing)
  if (!file) return null
  try {
    const stat = await file.stat()
    check(stat.isFile() && stat.nlink === 1 && (large || stat.size < 262144), '对话索引不可用。', 409)
    return JSON.parse(await file.readFile('utf8'))
  } finally { await file.close() }
}

async function writeJson(home, id, value, folder) {
  const path = await fileFor(home, id, true, folder)
  return writeLocal(path,value)
}

export async function writeLocal(path,value) {
  const temp = path + '.' + randomUUID()
  try {
    await writeFile(temp, JSON.stringify(value), {mode:0o600, flag:'wx'})
    await rename(temp, path)
  } finally { await rm(temp, {force:true}) }
}

export async function readThread(home, id) {
  const record = await readJson(home, id)
  if (!record) return null
  check(record.id === id && typeof record.route === 'string', '对话索引已损坏。', 409)
  validateThread(record)
  return record
}

export async function indexes(home) {
  const files = await readdir(join(home,'web-threads')).catch(missing)
  const records = []
  for (const file of files || []) {
    if (!file.endsWith('.json')) continue
    const record = await readThread(home, file.slice(0,-5)).catch(() => null)
    if (record) records.push(record)
  }
  return records
}

function validateThread(record) {
  if (record.threadId) {
    chatId(record.threadId)
    if (!record.starting || record.turnId) chatId(record.turnId)
    if (record.previous) {
      check(Array.isArray(record.previous) && !record.previous.includes(record.threadId)
        && new Set(record.previous).size === record.previous.length)
      record.previous.forEach(chatId)
    }
  }
}

export async function writeIndex(home, record) {
  validateThread(record)
  await writeJson(home,record.id,record)
}

// Team membership belongs to the local profile, never the working tree.
export async function readTeam(home,key) {
  const path=await fileFor(home,key,false,'web-teams')
  return path && readLocal(path)
}

export async function writeTeam(home,key,team) {
  check(Buffer.byteLength(JSON.stringify(team))<262144,'团队配置过大。')
  await writeJson(home,key,team,'web-teams')
}

// Only messages with no visible CLI turn belong here. Group them by the
// preceding native turn so a mixed chat can be rendered in its original order.
export async function supplements(home, record) {
  if (!record?.hasText) return []
  const blocks = await readJson(home,record.id,'web-messages')
  check(Array.isArray(blocks), '找不到仅聊天记录。', 409)
  for (const block of blocks) for (const message of block.messages) validateImages(message.images)
  return blocks
}

async function saveText(home, record, blocks) {
  if (!blocks.length) return
  await writeJson(home,record.id,blocks,'web-messages')
  record.hasText = true
}

// The CLI can create a rollout lazily. Bind its ID before the first turn and
// retain the previous checkpoint until Codex confirms which turn started.
export async function bindThread(home, id, session) {
  const {revision, route, mode, additional, threadId, projectRef} = session
  const record = {...session.record, id, revision, route, mode, additional, project:projectRef,
    threadId, starting:true, updated:Date.now(), stats:session.stats}
  if (session.leadTeam) record.leadTeam=session.leadTeam
  if (session.record?.threadId !== threadId) {
    record.sensitiveTool=!!session.project?.sensitiveTool
    record.browserTool=!!session.project?.browserTool
    record.teamTools=session.project?.teamTools ? 2 : 0
    record.workerTools=!!session.project?.workerTools
    if (session.record?.threadId) record.previous = [...(record.previous || []), session.record.threadId]
    record.turnId = null
  }
  if (session.handoffNote) {
    const {label,fallback} = session.handoffNote
    record.handoffNotes = {...record.handoffNotes,[threadId]:{label,fallback}}
  }
  if (session.activeTurn) record.turnId = session.activeTurn
  if (session.hasImages) record.nativeImages = true
  delete record.pending
  await writeIndex(home,record)
  session.record = record
}

export async function saveThread(home, id, session, prompt, images, steers) {
  const {revision, route, mode, additional, threadId, turnId, projectRef} = session
  const record = {...session.record, id, revision, route, mode, additional, project:projectRef, updated:Date.now()}
  record.stats = session.stats
  if (session.project) {
    if (session.hasImages) record.nativeImages = true
    Object.assign(record,{threadId,turnId,agents:session.policy.allowAgents,nativeApproval:session.project.nativeApproval})
    record.sensitiveFiles=session.project.sensitiveFiles
    record.browserEnabled=session.project.browserTool
    record.tempGuidance=session.project.tempGuidance
    record.coordinating=!!session.coordinator
    record.avoidIdle=session.policy.avoidIdle
    delete record.browserOrigin
    if (record.stats.goal) {
      record.goalTurns={...record.goalTurns,[turnId]:{state:record.stats.goal.state,step:session.goalStep}}
    }
    delete record.starting
    delete record.preview
    delete record.pending
    if (record.name) {
      await session.rpc.call('thread/name/set',{threadId,name:record.name})
      delete record.name
    }
  } else {
    const blocks = await supplements(home,record)
    const after = record.turnId ?? null
    if (blocks.at(-1)?.after !== after) blocks.push({after,messages:[]})
    const reply = splitReply(session.answer.text,steers)
    blocks.at(-1).messages.push({role:'user',text:prompt,images,
      ...(session.rotated && {handoff:true,handoffNote:session.handoffNote})},...reply.messages,{...session.answer,text:reply.text})
    if (session.shortContext) record.shortText = true
    if (!record.threadId) record.preview ??= prompt.slice(0,80)
    if (!session.interrupted && !session.answer.error) record.pending = true
    await saveText(home,record,blocks)
  }
  await writeIndex(home, record)
  session.record = record
}

// Store only the last successful model summary, beside the source chat.
// The browser cannot supply a checkpoint or request its raw contents.
export function readCheckpoint(home,id) {
  return readJson(home,id,'web-summaries')
}

export function saveCheckpoint(home,id,checkpoint) {
  return writeJson(home,id,checkpoint,'web-summaries')
}

// Keep the full review text out of the small thread index.
export async function readAnalyses(home,id) {
  return await readJson(home,id,'web-analyses') || {}
}

export async function saveAnalysis(home,id,turn,result,pending) {
  chatId(turn)
  const log=await readAnalyses(home,id)
  log[turn]=result
  // Keep one private, bounded retry context outside the per-turn results
  // projected into browser history. A successful review clears it.
  log.pending=pending && {turn,...pending}
  await writeJson(home,id,log,'web-analyses')
}

export async function readChanges(home,id) {
  return await readJson(home,id,'web-changes') || {}
}

export async function saveChanges(home,id,turn,changes) {
  chatId(turn)
  const log=await readChanges(home,id)
  log[turn]=changes
  await writeJson(home,id,log,'web-changes')
}

export async function removeThread(home, id) {
  for (const folder of ['web-messages','web-summaries','web-changes','web-analyses','web-threads']) {
    const path = await fileFor(home, id, false, folder)
    if (path) await rm(path, {force:true})
  }
}
