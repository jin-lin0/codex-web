import { constants, closeSync, fstatSync, lstatSync, openSync, readSync, realpathSync, ftruncateSync, writeSync } from 'node:fs'
import { basename, isAbsolute, relative, resolve, sep } from 'node:path'
import { redact } from './policy.js'

// Account stores and Codex Web's own control files are never delegable.
export const protectedHome=[
  '.config/codex-web','.config/codex-profile','.config/gh','.config/gcloud',
  '.config/git/credentials','.config/op','.azure','.password-store','.op',
  'Library/Keychains','Library/Cookies','Library/Safari',
  'Library/Application Support/Google/Chrome','Library/Application Support/Firefox',
  'Library/Application Support/Microsoft Edge','Library/Application Support/BraveSoftware'
]
export const protectedNames=[
  'credentials','secrets.json','tokens.json','tokens.txt','.pypirc','.yarnrc.yml',
  'id_ecdsa','id_dsa','*.p8','*.jks','*.keystore','*.kdbx'
]

// A native permission grant cannot override an explicit deny. This tool never
// changes a sandbox rule or runs a caller-supplied command.
export const fileTool={
  type:'function',name:'request_project_file',
  description:'Ask the user to approve one read or one exact text replacement in an existing protected project file. Never output credentials. No directories or account stores.',
  inputSchema:{
    type:'object',additionalProperties:false,
    properties:{
      path:{type:'string',description:'Absolute path inside a mounted workspace'},
      operation:{type:'string',enum:['read','replace']},reason:{type:'string'},
      before:{type:'string',description:'Unique original text for replace only'},
      after:{type:'string',description:'Replacement text for replace only'}
    },required:['path','operation','reason']
  }
}

const invalid=/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/
const fileName=/^(?:\.env(?:\..+)?|\.npmrc|\.pypirc|\.yarnrc\.yml|credentials(?:\.json)?|auth\.json|secrets\.json|tokens\.(?:json|txt)|.+\.(?:pem|key|p8))$/i
const internal=/^(?:\.codex.*|\.git|\.ssh|\.aws|\.kube|\.docker|\.gnupg|\.azure|\.config)$/i
const under=(root,path)=>{
  const child=relative(root,path)
  return child && child!=='..' && !child.startsWith('..'+sep) && !isAbsolute(child)
}
function validFile(path,project) {
  return typeof path==='string' && path.length<=4096 && !invalid.test(path) &&
    isAbsolute(path) && resolve(path)===path && fileName.test(basename(path)) &&
    !path.split(sep).some(part=>internal.test(part)) && project.paths.some(root=>under(root,path)) &&
    !protectedHome.some(entry=>under(resolve(project.home,entry),path)) &&
    realpathSync.native(path)===path
}
function identity(stat) {
  if (stat.isFile() && stat.nlink===1n && stat.size<=65536n) return [stat.dev,stat.ino,stat.ctimeNs,stat.size].join(':')
}

// Bound both the operation and its lifetime. Check the opened descriptor
// against the file shown for approval, not just the current path.
function readText(fd,expected) {
  const info=fstatSync(fd,{bigint:true})
  if (identity(info)!==expected) return
  const contents=Buffer.alloc(Number(info.size))
  let offset=0
  while (offset<contents.length) {
    const n=readSync(fd,contents,offset,contents.length-offset,offset)
    if (!n) return
    offset+=n
  }
  if (identity(fstatSync(fd,{bigint:true}))!==expected) return
  const text=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(contents)
  if (!text.includes('\0')) return text
}

export function fileRequest(args,project) {
  if (project.mode!=='enhanced' || project.sensitiveFiles!=='ask' || !project.sensitiveTool || !args) return
  const {path,operation,reason,before,after}=args
  const edit=operation==='replace'
  if (!edit && operation!=='read') return
  if (Object.keys(args).some(k=>!Object.hasOwn(fileTool.inputSchema.properties,k))) return
  if (typeof reason!=='string' || !reason.trim() || reason.length>500 || invalid.test(reason) || redact(reason)!==reason) return
  if (edit ? (!before || [before,after].some(v=>typeof v!=='string'||v.length>4096||invalid.test(v.replace(/[\n\r\t]/g,''))) || before===after)
    : before!=null || after!=null) return
  try {
    if (!validFile(path,project)) return
    const expected=identity(lstatSync(path,{bigint:true}))
    if (!expected) return
    const apply=()=>{
      if (!validFile(path,project)) return
      const fd=openSync(path,constants.O_NOFOLLOW|constants.O_NONBLOCK|(edit?constants.O_RDWR:constants.O_RDONLY))
      try {
        const text=readText(fd,expected)
        if (text===undefined || !edit) return text
        const start=text.indexOf(before)
        if (start<0 || start!==text.lastIndexOf(before)) return
        const next=Buffer.from(text.slice(0,start)+after+text.slice(start+before.length))
        if (next.length>65536 || identity(fstatSync(fd,{bigint:true}))!==expected) return
        let offset=0
        while (offset<next.length) {
          const n=writeSync(fd,next,offset,next.length-offset,offset)
          if (!n) return
          offset+=n
        }
        ftruncateSync(fd,next.length)
        return '已按批准的范围替换一处文本。'
      } finally { closeSync(fd) }
    }
    return {path,reason,operation,apply,change:edit ? {before:redact(before),after:redact(after)} : undefined}
  } catch { return }
}
