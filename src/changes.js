import { lstat, opendir, realpath } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { dirname, isAbsolute, join, resolve, sep } from 'node:path'
import { isCurrentProject, projectPath } from './projects.js'
import { displayablePath, localPath, visiblePath } from './finder.js'
import { isBuildOutput } from '../public/rules.js'

// Compare metadata, never file contents. A directory comparison can also see
// another writer; keep it distinguishable from a completed CLI patch.
const maxEntries=30000, maxChanges=2000

// Reuse the existing directory scans; never read source contents or infer
// a revision from a truncated scan. Directory enumeration order can vary.
function version(snapshot) {
  if (!snapshot || snapshot.partial) return
  const hash=createHash('sha256')
  for (const path of [...snapshot.files.keys()].sort()) {
    const {key,stamp}=snapshot.files.get(path)
    hash.update(JSON.stringify([path,key,stamp]))
  }
  return hash.digest('hex')
}
const skipped=/^(?:\.git|\.svn|\.hg|node_modules|__pycache__|\.cache|\.next|\.venv|\.DS_Store)$/i

// Display names only. Never treat a tool-supplied path as a workspace grant.
export function changePath(project,value) {
  if (typeof value!=='string' || !value || value.split(sep).includes('..') || !project.path) return null
  const file=localPath(resolve(project.path,value))
  if (!displayablePath(file,project.home)) return null
  const local=projectPath(project.paths.length || project.path===project.home ? project.paths : project.path,file)
  if (local) return local
  return file.startsWith(project.home+sep) ? '~'+file.slice(project.home.length) : file
}

async function metadata(file) {
  try {
    const stat=await lstat(file,{bigint:true})
    if (!stat.isFile() || stat.nlink!==1n) return undefined
    return {key:stat.dev+':'+stat.ino+':'+stat.birthtimeNs, stamp:stat.size+':'+stat.mtimeNs+':'+stat.ctimeNs,
      born:Number(stat.birthtimeMs),modified:Number(stat.mtimeMs),changed:Number(stat.ctimeMs)}
  } catch (error) { return error.code==='ENOENT' ? null : undefined }
}

async function snapshot(project) {
  const files=new Map()
  let count=0, partial=false
  for (const [index,root] of project.paths.entries()) {
    if (!await isCurrentProject(root,project.ids[index])) return {files,partial:true}
    const dirs=[root]
    for (const dir of dirs) {
      try {
        if (await realpath(dir)!==dir) { partial=true; continue }
        const pending=[]
        for await (const entry of await opendir(dir,{bufferSize:128})) {
          if (++count>maxEntries) { partial=true; break }
          if (skipped.test(entry.name) || entry.isSymbolicLink()) continue
          if (entry.isDirectory() && isBuildOutput(entry.name+'/')) continue
          const file=join(dir,entry.name)
          if (!visiblePath(file,project)) continue
          if (entry.isDirectory()) dirs.push(file)
          if (entry.isFile()) pending.push(file)
        }
        for (let i=0;i<pending.length;i+=64) {
          await Promise.all(pending.slice(i,i+64).map(async file=>{
            const info=await metadata(file)
            if (info) files.set(file,info)
          }))
        }
        if (count>maxEntries) return {files,partial:true}
      } catch { partial=true }
    }
  }
  return {files,partial}
}

// Commands can address files outside every attached root. Only sample explicit
// paths, including quoted paths and $HOME. Never execute, expand globs, or
// recursively inspect directories named in a command.
function candidates(text,cwd,project) {
  const paths=new Set()
  const words=/"([^"\n]+)"|'([^'\n]+)'|([^\s<>|;&'"()]+)/g
  for (const match of text.slice(0,64000).matchAll(words)) {
    let value=match[1] || match[2] || match[3]
    if (!value || /[*?\x00-\x1f]|^[-]/.test(value)) continue
    value=value.replace(/^(?:~|\$HOME|\$\{HOME\})\//,project.home+'/')
    if (!isAbsolute(value) && !value.includes('/') && !value.includes('.')) continue
    const file=localPath(resolve(cwd,value))
    const local=projectPath(project.paths,file)
    if (isBuildOutput(local ?? file) || local?.split(sep).some(part=>skipped.test(part))) continue
    if (visiblePath(file,project)) paths.add(file)
    if (paths.size>=64) break
  }
  return paths
}

async function sample(paths) {
  const files=new Map()
  await Promise.all([...paths].map(async file=>{
    const parent=await realpath(dirname(file)).catch(error=>error.code==='ENOENT' ? null : undefined)
    if (parent===null) { files.set(file,null); return }
    if (parent!==dirname(file)) return
    const value=await metadata(file)
    if (value!==undefined) files.set(file,value)
  }))
  return files
}

function compare(before,after,record) {
  const removed=new Map()
  for (const [path,old] of before) {
    const now=after.get(path)
    if (old && !now) removed.set(old.key,path)
    else if (old && now && (old.key!==now.key || old.stamp!==now.stamp)) record('update',path)
  }
  for (const [path,now] of after) {
    if (!now || before.get(path)) continue
    const previous=removed.get(now.key)
    if (previous) {
      record('move',previous,path)
      removed.delete(now.key)
    } else record('add',path)
  }
  for (const path of removed.values()) record('delete',path)
}

export class FileChanges {
  constructor(project,emit) {
    this.project=project
    this.full=project.mode==='full'
    this.emit=emit
    this.files=new Map()
    this.commands=new Map()
    this.pending=Promise.resolve()
    this.at=Date.now()
  }

  async start() {
    if (this.full && this.project.paths.length) this.before=await snapshot(this.project)
    this.initialVersion=version(this.before)
  }

  record(source,kind,file,destination) {
    const path=changePath(this.project,file), to=destination && changePath(this.project,destination)
    if (!path || destination && !to) { this.hidden=true; return }
    const key=JSON.stringify([kind,path,to])
    const previous=this.files.get(key)
    if (previous && source!=='patch') return
    if (!previous && this.files.size>=maxChanges) { this.partial=true; return }
    this.files.set(key,{kind,path,to,source})
    this.dirty=true
  }

  observe(method,item) {
    if (!item || !['item/started','item/completed'].includes(method)) return
    if (method==='item/completed' && item.type==='fileChange' && item.status==='completed') {
      for (const change of item.changes || []) {
        const kind=change?.kind?.type
        if (!['add','update','delete'].includes(kind)) continue
        const to=change.kind.move_path || change.kind.movePath
        this.record('patch',to?'move':kind,change.path,to)
      }
      this.publish()
    }
    if (!this.full || item.type!=='commandExecution') return
    if (method==='item/started') {
      const cwd=isAbsolute(item.cwd || '') ? item.cwd : this.project.path
      const command=String(item.command || '').replace(/^\/\S+\/(?:ba|z)?sh -\w*c '(.*)'$/s,'$1')
      const paths=candidates(command,cwd,this.project)
      // A short command can finish before its start notification reaches us.
      // Prefer the CLI's clock. For older clients give explicit output paths
      // a bounded grace period, without counting recent inputs as writes.
      const received=Date.now()
      const at=Number.isSafeInteger(item.startedAtMs) ? Math.min(received,Math.max(this.at,item.startedAtMs)) : received
      const outputs=new Set()
      for (const match of command.slice(0,64000).matchAll(/>{1,2}\s*("[^"\n]+"|'[^'\n]+'|[^\s<>|;&'"()]+)/g)) {
        for (const file of candidates(match[1],cwd,this.project)) if (paths.has(file)) outputs.add(file)
      }
      this.commands.set(item.id,{paths,before:sample(paths),at,outputs})
    } else {
      const command=this.commands.get(item.id)
      if (command) {
        this.commands.delete(item.id)
        this.queueComparison(command)
      }
    }
  }

  queueComparison({paths,before,at,outputs}) {
    // Start the I/O at command completion, apply the observations in order.
    const after=sample(paths)
    this.pending=this.pending.then(async()=>{
      this.afterCommand(paths,await before,await after,at,outputs)
    }).catch(()=>{this.partial=true})
  }

  afterCommand(paths,old,now,at,outputs) {
    for (const file of paths) {
      if (!old.has(file) || !now.has(file)) {
        old.delete(file)
        now.delete(file)
        continue
      }
      // A fast command can finish before its start event reaches the Web
      // process. Prefer the pre-turn state for mounted files.
      if (this.before && !this.before.partial && projectPath(this.project.paths,file)) {
        old.set(file,this.before.files.get(file) || null)
      } else {
        const start=Math.max(this.at,at-(outputs.has(file)?500:10))
        if (now.get(file)?.born>=start && now.get(file).modified>=start) old.set(file,null)
      }
    }
    compare(old,now,(...args)=>this.record('command',...args))
    if (this.before) for (const [file,state] of now) {
      if (!projectPath(this.project.paths,file)) continue
      if (state) this.before.files.set(file,state)
      else this.before.files.delete(file)
    }
    if (this.dirty) this.publish()
  }

  publish() {
    if (!this.files.size && !this.hidden && !this.full) return
    this.dirty=false
    this.emit({type:'changes',changes:{at:this.at,files:[...this.files.values()],full:this.full,
      unmounted:this.full && !this.project.paths.length,partial:!!this.partial,hidden:!!this.hidden}})
  }

  async finish() {
    for (const command of this.commands.values()) this.queueComparison(command)
    await this.pending
    if (this.before) {
      const after=await snapshot(this.project)
      this.partial ||= this.before.partial || after.partial
      if (!this.partial) this.finalVersion=version(after)
      // A truncated scan or a replaced root must not turn missing observations
      // into a mass deletion or claim every existing file was added.
      if (this.partial) {
        for (const key of this.before.files.keys()) if (!after.files.has(key)) this.before.files.delete(key)
        for (const key of after.files.keys()) if (!this.before.files.has(key)) after.files.delete(key)
      }
      compare(this.before.files,after.files,(...args)=>this.record('directory',...args))
      // A removal doesn't leave a file timestamp to compare with the check.
      // Leave the version unconfirmed when the order cannot be established.
      if (this.finalVersion && !this.partial && !this.hidden &&
        [...this.files.values()].every(f=>['add','update'].includes(f.kind))) {
        this.lastWrite=0
        for (const file of after.files.values()) this.lastWrite=Math.max(this.lastWrite,file.changed,file.modified)
      }
    }
    this.publish()
  }
}
