import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { lstat, opendir, realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, isAbsolute, join, parse, relative, resolve, sep } from 'node:path'
import { promisify } from 'node:util'
import { WebError, check, fields, chatId, validateProjectIds } from './validation.js'
import { protectedNames } from './sensitive.js'
import { readLocal, writeLocal } from './threads.js'
import { settingsFile } from './settings-file.js'

const execute = promisify(execFile)
const unavailable = '找不到该项目目录，或没有访问权限。请检查路径。'
const restricted = '请选择具体的项目文件夹，不能选择主目录、系统目录或隐藏目录。'
const unsafePath = /[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/
const privatePart = /^(?:\.env.*|\.codex.*|\.ssh|\.aws|\.gnupg|\.npmrc|\.git|auth\.json|credentials(?:\.json)?|id_rsa|id_ed25519|.*\.(?:pem|key|p12|pfx))$/i
const generated = /^(?:node_modules|vendor|coverage|dist|build|target|__pycache__)$/i

// The query filters names, never constructs a path. Walk registered roots
// breadth first, without opening file contents or following symlinks.
async function fileNames(root, signal) {
  const dirs = [''], files = []
  let scanned = 0
  for (const parent of dirs) {
    signal.throwIfAborted()
    const path = join(root,parent)
    if (await realpath(path).catch(()=>null) !== path) continue
    try {
      const directory = await opendir(path,{bufferSize:128})
      for await (const entry of directory) {
        signal.throwIfAborted()
        if (++scanned > 30000) return {files,partial:true}
        const name = entry.name
        if (name.startsWith('.') || privatePart.test(name) || unsafePath.test(name)) continue
        const lower = name.toLowerCase()
        if (protectedNames.some(p=>p[0]==='*' ? lower.endsWith(p.slice(1)) : lower===p)) continue
        const relative = join(parent,name)
        if (entry.isDirectory() && !generated.test(name)) dirs.push(relative)
        if (entry.isFile()) files.push(relative)
      }
    } catch {
      signal.throwIfAborted()
      // A directory can disappear or be unreadable during the walk.
    }
  }
  return {files,partial:false}
}

export function grantablePath(path, {home, paths, mode}) {
  if (typeof path !== 'string' || !isAbsolute(path) || resolve(path) !== path || path.length > 4096
    || unsafePath.test(path) || path.split(sep).some(part => privatePart.test(part) || part.startsWith('.'))) return false
  if (projectPath(paths,path)) return true
  return ['ask','enhanced'].includes(mode) && allowedRoot(path,home)
    && (path.startsWith(home + sep) || path.startsWith('/Volumes/'))
    && !/^Library(\/|$)/i.test(relative(home,path))
}

// Work with event metadata only. Never open a path supplied by a tool event.
export function projectPath(root, path) {
  if (!root || typeof path !== 'string' || !path || unsafePath.test(path) || path.split(sep).includes('..')) return null
  if (Array.isArray(root)) {
    if (!root.length) return null
    const absolute = resolve(root[0], path)
    for (const [index, dir] of root.entries()) {
      const name = projectPath(dir, absolute)
      if (name) return name === '.' || root.length === 1 ? name : '[' + (index + 1) + '] ' + basename(dir) + '/' + name
    }
    return null
  }
  const name = relative(root, resolve(root, path))
  if (isAbsolute(name) || name === '..' || name.startsWith('..' + sep)
    || name.split(sep).some(part => privatePart.test(part))) return null
  return name || '.'
}
const picker = `try
  return POSIX path of (choose folder with prompt "选择 Codex Web 要查阅的项目目录")
on error number -128
  return ""
end try`

async function chooseDirectory(signal) {
  check(process.platform === 'darwin', '当前系统请直接填写项目的绝对路径。')
  try {
    const { stdout } = await execute('/usr/bin/osascript', ['-e', picker], { signal, timeout: 120000 })
    return stdout.replace(/\r?\n$/, '')
  } catch {
    throw new WebError('无法打开系统选择器，请直接填写项目路径。')
  }
}

function allowedRoot(path, home) {
  return !unsafePath.test(path) && path !== parse(path).root && path !== home && !home.startsWith(path + sep)
    && !/^\/(?:private|private\/tmp|private\/var|var|tmp|Users|home|Volumes|opt)\/?$/i.test(path)
    && !path.split(sep).some(part => part.startsWith('.'))
    && !/^\/(?:System|Library|Applications|dev|proc|sys|etc|bin|sbin|usr|private\/etc)(?:\/|$)/i.test(path)
    && !/^\/Users\/[^/]+(?:\/Library(?:\/|$)|$)/i.test(path)
}

// Only the canonical path identifies a saved project or conversation.
function projectId(path) {
  return createHash('sha256').update(path).digest('hex')
}

// Keep this stamp in memory to detect a replacement during a running operation.
export async function directoryStamp(path) {
  try {
    const stat = await lstat(path, { bigint: true })
    if (stat.isDirectory() && await realpath(path) === path) return stat.dev + ':' + stat.ino
  } catch { /* Missing or inaccessible. */ }
  return null
}

export async function sameDirectory(path, stamp) {
  return !!stamp && await directoryStamp(path) === stamp
}

function title(value) {
  check(typeof value==='string' && value.trim() && value.length<=100 && !unsafePath.test(value),'项目名应为 1 至 100 个可见字符。')
  return value.trim()
}

function signature(dirs) { return dirs.map(d=>d.id).join(',') }

export class Projects {
  #suggestions = new Map()
  #saved = []
  #version = ''
  #ready
  #writing = false
  #roots = new Map()
  #fileLists = new Map()
  #home
  #choose
  #choosing = false

  constructor({ env, choose = chooseDirectory }) {
    this.#home = env?.HOME || homedir()
    this.#choose = choose
  }

  async #read() {
    const file = await settingsFile(this.#home,'projects.json')
    const data = file && await readLocal(file)
    if (!data) {
      this.#saved=[]
      this.#version=''
      return
    }
    chatId(data.version)
    check(Array.isArray(data.items),'项目列表不可用。',409)
    const home = await realpath(this.#home)
    const saved = data.items.map(item=>{
      chatId(item.key)
      check(Array.isArray(item.dirs) && item.dirs.length>=1)
      const dirs = item.dirs.map(({id,path})=>{
        check(typeof path==='string' && path.length<=4096 && isAbsolute(path) && resolve(path)===path
          && allowedRoot(path,home) && typeof id==='string' && /^[a-f0-9]{64}$/.test(id),'项目目录记录无效。',409)
        return {id,path,name:basename(path)}
      })
      check(new Set(dirs.map(d=>d.id)).size===dirs.length)
      return {key:item.key,name:title(item.name),dirs}
    })
    check(new Set(saved.map(s=>s.key)).size===saved.length)
    this.#version=data.version
    this.#saved=saved
  }

  async #restore() {
    const dirs=new Map(this.#saved.flatMap(item=>item.dirs.map(d=>[d.id,d])))
    for (const [id,dir] of dirs) {
      if (projectId(dir.path)===id && await directoryStamp(dir.path)) this.#roots.set(id,dir)
      else this.#roots.delete(id)
    }
  }

  async #load() {
    this.#ready ??= this.#read().then(()=>this.#restore()).catch(error=>{ this.#ready=null; throw error })
    await this.#ready
  }

  async list() {
    if (this.#ready && !this.#writing) {
      await this.#ready
      await this.#read()
      await this.#restore()
    } else await this.#load()
    return this.#snapshot()
  }

  #snapshot() {
    return {browse:process.platform==='darwin',projects:[...this.#roots.values()].reverse(),
      version:this.#version,workspaces:this.#saved.map(({key,name,dirs})=>({
        key,name,dirs,missing:dirs.some(dir=>!this.#roots.has(dir.id))
      }))}
  }

  // Saving requires a complete set of explicitly submitted directory paths.
  // Never derive persistent grants from a CLI history record or a browse preview.
  async workspace(body,signal) {
    fields(body,['action','key','name','paths','version'])
    const {action,key,paths,version}=body
    check(['save','remove','use'].includes(action))
    await this.#load()
    check(!this.#writing,'项目列表正在更新，请稍后重试。',409)
    this.#writing=true
    try {
      const existing=this.#saved.find(p=>p.key===key)
      if (body.name!==undefined) check(typeof body.name==='string')
      if (key!==undefined || action==='remove') check(existing,'项目已移除，请刷新。',409,'projectChanged')
      if (action!=='use') check(version===this.#version,'项目列表已有更新，请刷新后重试。',409,'projectChanged')
      const dirs=[]
      let entry
      if (action!=='remove') {
        check(Array.isArray(paths) && paths.length>=1,'请至少选择一个目录。')
        const seen=new Set()
        for (const path of paths) {
          check(typeof path==='string','请填写有效的目录。')
          const dir=await this.#directory(path)
          check(!seen.has(dir.id),'目录已添加，请移除重复的路径。')
          seen.add(dir.id)
          dirs.push(dir)
        }
      }
      check(!signal.aborted,'已取消。')
      if (action!=='use') {
        const same=this.#saved.find(p=>signature(p.dirs)===signature(dirs))
        check(!same || !existing || same.key===key,'已有项目使用这组目录。',409)
        const next=this.#saved.filter(p=>p.key!==key && p!==same)
        if (action==='save') {
          entry={key:existing?.key || same?.key || randomUUID(),
            name:title(body.name || same?.name || dirs[0].name.slice(0,100)),dirs}
          next.unshift(entry)
        }
        const catalog={version:randomUUID(),items:next}
        check(Buffer.byteLength(JSON.stringify(catalog))<262144,'项目列表过大，请移除不再使用的项目。')
        const file=await settingsFile(this.#home,'projects.json',true)
        const previous=await readLocal(file)
        check((previous?.version || '')===this.#version,'项目列表已有更新，请刷新后重试。',409,'projectChanged')
        await writeLocal(file,catalog)
        this.#version=catalog.version
        this.#saved=next
      }
      for (const dir of dirs) this.#register(dir)
      return {...this.#snapshot(),dirs,key:entry?.key}
    } finally { this.#writing=false }
  }

  #register(dir) {
    this.#roots.delete(dir.id)
    this.#roots.set(dir.id,dir)
    this.#suggestions.delete(dir.id)
  }

  // Opening a transcript must not authorize the workspace recorded by the CLI.
  async describe(path) {
    if (!isAbsolute(path) || !allowedRoot(path,await realpath(this.#home))) return null
    if (!await directoryStamp(path)) return null
    return {id:projectId(path),name:basename(path),extra:[]}
  }

  // A known path is only a suggestion. Returning it to the confirmation
  // dialog must never add the directory to the authorized roots.
  async suggest(id,path) {
    if (!id || this.#roots.has(id)) return false
    const candidate = await this.describe(path)
    if (candidate?.id!==id) return false
    this.#suggestions.set(id,path)
    return true
  }

  async select(body, signal) {
    fields(body, ['path','preview','suggestion'])
    if (body.suggestion!==undefined) {
      check(body.preview===true && body.path===undefined && typeof body.suggestion==='string')
      const path=this.#suggestions.get(body.suggestion)
      if (!path) return {project:null}
      const project=await this.#directory(path)
      return {project:project.id===body.suggestion?project:null}
    }
    check(body.preview===undefined || body.preview===true)
    let path = body.path
    if (path === undefined) {
      check(!this.#choosing, '已有目录选择窗口，请先完成选择。', 409)
      this.#choosing = true
      try { path = await this.#choose(signal) }
      finally { this.#choosing = false }
      if (!path) return { project: null }
    }
    const project=await this.#directory(path)
    if (!body.preview) this.#register(project)
    return {project}
  }

  async #directory(path) {
    check(typeof path === 'string' && path.length <= 4096 && !unsafePath.test(path)
      && (isAbsolute(path) || path.startsWith('~/')), '请输入绝对路径或以 ~/ 开头的项目路径。')
    if (path.startsWith('~/')) path = join(this.#home, path.slice(2))
    check(allowedRoot(path, this.#home), restricted)
    try { path = await realpath(path) }
    catch { throw new WebError(unavailable) }
    check(allowedRoot(path, await realpath(this.#home)), restricted)
    check(await directoryStamp(path), unavailable)
    return { id: projectId(path), name: basename(path), path }
  }

  async resolve(id, expectedStamp) {
    if (!id) return null
    await this.#load()
    const project = this.#roots.get(id)
    const stamp = project && await directoryStamp(project.path)
    if (!stamp || (expectedStamp && stamp !== expectedStamp)) {
      this.#roots.delete(id)
      throw new WebError('项目目录已失效，请重新选择原目录后继续。', 409, 'projectExpired')
    }
    return {...project,stamp}
  }

  async files(body, signal) {
    fields(body,['projectId','additionalProjectIds','query'])
    validateProjectIds(body)
    check(body.projectId && typeof body.query==='string' && body.query.length<=256 && !unsafePath.test(body.query))
    const ids = [body.projectId,...(body.additionalProjectIds || [])]
    const query = body.query.normalize().toLowerCase().replace(/^\.\//,'')
    const matches = [], stamps = []
    let partial = false
    for (const [index,id] of ids.entries()) {
      const root = await this.resolve(id)
      stamps.push(root.stamp)
      let list = this.#fileLists.get(id)
      if (list?.stamp !== root.stamp || list.until < Date.now()) {
        list = await fileNames(root.path,signal)
        list.stamp = root.stamp
        list.until = Date.now()+5000
        if (this.#fileLists.size>=16) this.#fileLists.delete(this.#fileLists.keys().next().value)
        this.#fileLists.set(id,list)
      }
      partial ||= list.partial
      for (const path of list.files) {
        const key = path.normalize().toLowerCase()
        if (!key.includes(query)) continue
        const name = basename(key)
        const rank = name===query ? 0 : name.startsWith(query) ? 1 : name.includes(query) ? 2 : 3
        matches.push({index,path,rank})
      }
    }
    matches.sort((a,b)=>a.rank-b.rank || a.path.length-b.path.length || a.index-b.index || a.path.localeCompare(b.path))
    const items = []
    const roots = await Promise.all(ids.map((id,i)=>this.resolve(id,stamps[i])))
    for (const {index,path} of matches) {
      signal.throwIfAborted()
      const file = join(roots[index].path,path)
      const stat = await lstat(file).catch(()=>null)
      if (!stat?.isFile() || stat.nlink!==1 || await realpath(file).catch(()=>null)!==file) continue
      items.push({index,path})
      if (items.length===30) break
    }
    return {items,partial}
  }
}
