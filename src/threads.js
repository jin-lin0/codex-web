import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, mkdir, open, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join, resolve, sep } from 'node:path'
import { chatId, check } from './validation.js'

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
    if (['sessions', 'archived_sessions', 'web-threads', 'web-messages'].includes(name)) {
      const dir = await lstat(join(home, name)).catch(missing)
      check(!dir || dir.isDirectory(), '会话目录为共享链接或不可用，请检查配置。', 409)
    } else if (/^state(_\d+)?\.sqlite(-wal|-shm|-journal)?$/.test(name)) {
      const db = await lstat(join(home, name)).catch(missing)
      check(!db || (db.isFile() && db.nlink === 1), '会话数据库为共享链接或不可用，请检查配置。', 409)
    }
  }
}

export async function checkThreadPath(home, thread) {
  const root = join(await realpath(home), 'sessions')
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
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(missing)
  if (!file) return null
  try {
    const stat = await file.stat()
    check(stat.isFile() && stat.nlink === 1 && (folder || stat.size < 65536), '对话索引不可用。', 409)
    return JSON.parse(await file.readFile('utf8'))
  } finally { await file.close() }
}

async function writeJson(home, id, value, folder) {
  const path = await fileFor(home, id, true, folder)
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
  if (record.threadId) {
    chatId(record.threadId)
    chatId(record.turnId)
  }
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

export async function writeIndex(home, record) {
  if (record.threadId) {
    chatId(record.threadId)
    chatId(record.turnId)
  }
  await writeJson(home,record.id,record)
}

// Only messages with no visible CLI turn belong here. Group them by the
// preceding native turn so a mixed chat can be rendered in its original order.
export async function supplements(home, record) {
  if (!record?.hasText) return []
  const blocks = await readJson(home,record.id,'web-messages')
  check(Array.isArray(blocks), '找不到仅聊天记录。', 409)
  return blocks
}

async function saveText(home, record, blocks) {
  if (!blocks.length) return
  await writeJson(home,record.id,blocks,'web-messages')
  record.hasText = true
}

export async function saveThread(home, id, session, prompt) {
  const {revision, route, mode, additional, threadId, turnId, projectRef} = session
  const record = {...session.record, id, revision, route, mode, additional, project:projectRef, updated:Date.now()}
  if (session.project) {
    Object.assign(record,{threadId,turnId})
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
    blocks.at(-1).messages.push({role:'user',text:prompt},session.answer)
    if (!record.threadId) record.preview ??= prompt.slice(0,80)
    record.pending = true
    await saveText(home,record,blocks)
  }
  await writeIndex(home, record)
  session.record = record
}

export async function removeThread(home, id) {
  for (const folder of ['web-threads','web-messages']) {
    const path = await fileFor(home, id, false, folder)
    if (path) await rm(path, {force:true})
  }
}
