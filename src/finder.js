import { execFile } from 'node:child_process'
import { lstat, realpath } from 'node:fs/promises'
import { basename, isAbsolute, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { check, WebError } from './validation.js'
import { grantablePath, projectPath } from './projects.js'
import { protectedHome, protectedNames } from './sensitive.js'

const execute=promisify(execFile)
const invalid='无法在访达中显示此路径。'

// Resolve the standard macOS aliases without following user-controlled links.
export function localPath(file) {
  return process.platform==='darwin' ? file.replace(/^\/tmp\//,'/private/tmp/').replace(/^\/var\/folders\//,'/private/var/folders/') : file
}

// A CLI event can name an ordinary file outside the mounted workspace.
// Displaying its name must never allow opening or inspecting it.
export function displayablePath(file,home) {
  if (!file || file.length>4096 || !isAbsolute(file) || resolve(file)!==file || /[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/.test(file)) return false
  const parts=file.toLowerCase().split(sep)
  if (parts.some(part=>['.kube','.docker','.gnupg','.azure','.netrc'].includes(part))) return false
  if (parts.some(part=>protectedNames.some(p=>p.startsWith('*') ? part.endsWith(p.slice(1)) : part===p))) return false
  if (home && file.startsWith(home+sep)) {
    const name=file.slice(home.length+1).toLowerCase()
    if (protectedHome.some(p=>name===p.toLowerCase() || name.startsWith(p.toLowerCase()+sep))) return false
  }
  return !!projectPath(sep,file)
}

// Links and filesystem scans have stricter location requirements.
export function visiblePath(file, {paths,home}) {
  if (!displayablePath(file,home)) return false
  if (projectPath(paths,file)) return true
  return grantablePath(file,{paths:[],home,mode:'ask'}) ||
    (file.startsWith('/private/tmp/') && !file.split(sep).some(part=>part.startsWith('.')))
}

function parseTarget(target,{paths,home}) {
  check(typeof target==='string' && target.length && target.length<=4096,invalid)
  let path=target.replace(/(?:#L\d+(?:C\d+)?(?:-L?\d+)?|:\d+(?::\d+)?)$/i,'')
  try {
    if (/^file:\/\//i.test(path)) {
      const url=new URL(path)
      check(!url.host && !url.search && !url.hash,invalid)
      path=fileURLToPath(url)
    } else path=decodeURIComponent(path)
  } catch { throw new WebError(invalid) }
  check(path && !/^[a-z][\w+.-]*:|^\/\/|[\\\x00-\x1f]/i.test(path) && !path.split('/').includes('..'),invalid)
  const group=/^\[(\d+)\] ([^/]+)\/(.+)$/.exec(path)
  if (group) {
    const dir=paths[Number(group[1])-1]
    check(dir && basename(dir)===group[2], '原工作目录已变更，请先核对目录。')
    path=join(dir,group[3])
  } else if (path.startsWith('~/')) path=join(home,path.slice(2))
  else if (!isAbsolute(path)) {
    check(paths[0],'相对路径需要先选择项目目录。')
    path=join(paths[0],path)
  }
  return localPath(resolve(path))
}

async function reveal(file) {
  check(process.platform==='darwin','当前系统不支持访达。')
  // Select in Finder, never launch the linked application, file or URL.
  await execute('/usr/bin/open',['-R',file],{timeout:5000,maxBuffer:4096})
}

export async function showInFinder(target,scope,open=reveal) {
  const file=parseTarget(target,scope)
  check(visiblePath(file,scope),invalid)
  const stat=await lstat(file).catch(()=>null)
  check(stat && (stat.isDirectory() || stat.isFile() && stat.nlink===1) &&
    await realpath(file).catch(()=>null)===file,'文件已移动、已删除或为链接，无法定位。')
  try { await open(file) }
  catch (error) { throw error instanceof WebError ? error : new WebError(invalid) }
  return {ok:true}
}
