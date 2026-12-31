import {isUtf8} from 'node:buffer'
import {execFile} from 'node:child_process'
import {promisify} from 'node:util'
import {randomUUID} from 'node:crypto'
import {constants} from 'node:fs'
import {realpath,lstat,open} from 'node:fs/promises'
import {join,extname} from 'node:path'
import {projectPath} from './projects.js'
import {visiblePath} from './finder.js'
import {displayText} from './details.js'
import {check,fields,WebError,chatId} from './validation.js'

const execute=promisify(execFile)
const imageTypes={'.png':'png','.jpg':'jpeg','.jpeg':'jpeg','.gif':'gif','.webp':'webp'}
function allowed(root,path) {
  return typeof path==='string' && path && !path.split('/').some(n=>!n || n.startsWith('.')) &&
    projectPath(root,path)===path && visiblePath(join(root,path),{paths:[root]})
}

async function filePreview(root,path) {
  check(allowed(root,path),'无法预览此路径。')
  const file=join(root,path)
  const stat=await lstat(file).catch(()=>null)
  check(stat?.isFile() && stat.nlink===1 && await realpath(file)===file,'文件已变更或包含链接。',409)
  const extension=extname(file).toLowerCase(),type=imageTypes[extension]
  const max=type?4*1024*1024:512*1024
  check(stat.size<=max,'文件过大，请在本机打开。')
  const handle=await open(file,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK)
  try {
    const actual=await handle.stat()
    check(actual.ino===stat.ino && actual.dev===stat.dev && actual.nlink===1 && actual.size===stat.size,'文件已变更。')
    const data=Buffer.alloc(stat.size)
    const {bytesRead}=await handle.read(data)
    check(bytesRead===stat.size,'读取时文件已变更。')
    if (type) {
      const header=data.subarray(0,16).toString('hex')
      const magic={png:/^89504e470d0a1a0a0000000d49484452/,jpeg:/^ffd8ff/,gif:/^47494638(37|39)61/,webp:/^52494646.{8}57454250/}
      check(magic[type].test(header),'图片内容与扩展名不匹配。')
      return {image:'data:image/'+type+';base64,'+data.toString('base64')}
    }
    check(!data.includes(0) && isUtf8(data),'仅支持 UTF-8 文本和常见图片。')
    return {text:displayText(data.toString(),Infinity),extension}
  } finally { await handle.close() }
}

function repository(root,signal) {
  const env={PATH:process.env.PATH,LANG:'C',GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null',
    GIT_TERMINAL_PROMPT:'0',GIT_OPTIONAL_LOCKS:'0',GIT_LITERAL_PATHSPECS:'1',GIT_ALLOW_PROTOCOL:''}
  return async (...args)=>{
    try {
      const {stdout}=await execute('git',['-c','core.hooksPath=/dev/null','-c','core.fsmonitor=false','-c','color.ui=false',
        '-c','diff.renames=false','--no-pager',...args],{cwd:root,env,signal,timeout:20000,maxBuffer:2*1024*1024})
      return stdout.trimEnd()
    } catch (e) {
      throw new WebError(e.code==='ERR_CHILD_PROCESS_STDIO_MAXBUFFER'?'Git 输出过大，请在本机查看。':'Git 操作未完成，请核对仓库、分支和本地改动。',409)
    }
  }
}
const lock=new Set()
const status=git=>git('status','--porcelain=v1','-z','--no-renames','--untracked-files=normal','--ignore-submodules=all')
const diff=(git,...args)=>git('diff','--no-ext-diff','--no-textconv','--no-renames','--ignore-submodules=all',...args)
async function trees(root,git) {
  const records=(await git('worktree','list','--porcelain','-z')).split('\0\0')
  const list=[]
  for (const block of records) {
    const [path,head,ref]=block.split('\0')
    const tree=/^branch refs\/heads\/desk-([a-f0-9-]{36})$/.exec(ref)?.[1]
    if (!tree || path!=='worktree '+root+'.desk-'+tree) continue
    list.push({tree,path:path.slice(9),head:head.slice(5)})
  }
  return list
}
export async function inspect(root,body,signal) {
  fields(body,['projectId','action','path','tree','head','target','branch'])
  const {action,path,tree}=body
  if (action==='file') return filePreview(root,path)
  const git=repository(root,signal)
  check(await git('rev-parse','--show-toplevel')===root,'请打开 Git 仓库的根目录。')
  if (action==='tree') {
    chatId(tree)
    const item=(await trees(root,git)).find(t=>t.tree===tree)
    check(item && await realpath(item.path)===item.path,'工作树已变化，请刷新。',409)
    return item
  }
  const head=await git('rev-parse','--verify','HEAD')
  const branch=await git('branch','--show-current')
  if (action==='diff') {
    check(allowed(root,path),'无法查看该文件差异。')
    return {text:displayText(await diff(git,head,'--',path),120000)}
  }
  const changes=(await status(git)).split('\0').filter(Boolean)
  const worktrees=await trees(root,git)
  if (action==='git') return {branch:displayText(branch,160),head,worktrees,dirty:!!changes.length,
    log:displayText(await git('log','-12','--format=%h %s'),2400),
    files:changes.map(line=>({change:line.slice(0,2).trim(),path:line.slice(3)})).filter(f=>allowed(root,f.path)).slice(0,250)}
  check(!lock.has(root),'工作树正在更新，请稍后再试。',409)
  lock.add(root)
  try {
    check(body.head===head && branch===body.branch && await git('rev-parse','HEAD')===head,'当前版本已变化，请重新核对。',409)
    if (action==='createTree') {
      const tree=randomUUID(),dir=root+'.desk-'+tree
      await git('worktree','add','-b','desk-'+tree,'--',dir,head)
      return {tree,path:dir,head}
    }
    chatId(tree)
    const item=worktrees.find(t=>t.tree===tree)
    check(item && await realpath(item.path)===item.path,'工作树已变化，请刷新。',409)
    const peer=repository(item.path,signal)
    check(await peer('rev-parse','--show-toplevel')===item.path && await peer('rev-parse','HEAD')===item.head,'工作树已变化。')
    const clean=!changes.length && !(await status(peer))
    const compatible=await git('merge-base',head,item.head)===head
    const files=(await diff(git,'--name-only','-z',head,item.head,'--')).split('\0').filter(Boolean)
    const safe=files.every(p=>allowed(root,p))
    const patch=safe ? await diff(git,head,item.head,'--') : ''
    const text=displayText(patch,160000)
    const reason=!clean?'先提交或处理两边的本地改动。':!branch || !compatible?'分支已分叉或未检出分支，请手动合并。':
      head===item.head?'没有新提交。':!safe || text!==patch || /^Binary files /m.test(text)?
        '包含隐藏文件、二进制文件、脱敏或截断内容，请在本机核对并合并。':''
    if (action==='reviewTree') return {target:item.head,text,reason}
    check(action==='mergeTree' && !reason && item.head===body.target && await git('rev-parse','HEAD')===head &&
      await git('branch','--show-current')===branch && !(await status(git)) && await peer('rev-parse','HEAD')===item.head,
      '仅支持已核对、工作区干净的快进合并。',409)
    await git('merge','--ff-only','--no-overwrite-ignore','--no-edit','--no-stat',item.head)
    return {head:item.head}
  } finally { lock.delete(root) }
}
